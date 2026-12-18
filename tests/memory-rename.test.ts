/**
 * The wiki is called Memory (its entries skills & facts) and an agent's Notes
 * its working memory, everywhere an agent reads them; their former names keep
 * working (wiki features/organization-wiki § Names). This file guards both:
 *   · what agents read — every rendered prompt variant, every tool's
 *     description and parameters, the MCP servers' lists — names no "wiki" and
 *     no "Notes" (the agent's store), outside a short allowlist of identifiers;
 *   · the former tool names answer as the new ones do, on the function rails
 *     (callable, unlisted) and on MCP (listed last, one line, named by no prompt).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { assemblePrompt } from '../src/agent/prompt.js';
import { GLOBAL_INSTRUCTIONS } from '../src/agent/instructions.js';
import { COMPUTERLESS_TOOL_SCHEMAS, PLATFORM_TOOL_SCHEMAS, TOOL_SCHEMAS, computerlessToolHandlers, platformToolHandlers, type ToolSchema } from '../src/agent/tools.js';
import { AskToolset } from '../src/agent/computerless.js';
import { sessionSaveNotice } from '../src/agent/session-notice.js';
import { LONG_RUNNING_HINT, WRITE_NOTES_NOW, briefingText, longRunningGuide, longRunningSwitchedText, notesPageContent, notesSizeText, upkeepText } from '../src/domain/long-running.js';
import { MEMORY_TOOL_ALIASES, canonicalApiPath, entryKindLabel, storedEntryKind } from '../src/domain/memory-tools.js';
import { wikiToolAnswer } from '../src/domain/wiki-versions.js';
import { buildWikiPromptContext, listWiki, readWikiPage, renderWikiToc, wikiRoot, writeWikiPage } from '../src/wiki/wiki.js';
import { createPlatformMcpServer, type PlatformOps } from '../src/platform/mcp.js';
import { REMOTE_MCP_TOOL_NAMES } from '../src/platform/remote-mcp.js';
import { TOOL_NOTES } from '../src/platform/mcp-tool-notes.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { CAPABILITY_GROUPS, ORGANIZATION_WIKI_WRITE_DENIED } from '../src/platform/capabilities.js';
const catalogText = () => JSON.stringify(PLATFORM_API_CATALOG);
import { notesPinFor } from '../src/activities/long-running.js';
import { routedUrl } from '../src/gateway/request-deadline.js';

const FORMER = Object.keys(MEMORY_TOOL_ALIASES);
const CURRENT = Object.values(MEMORY_TOOL_ALIASES);

/**
 * Strays in text an agent or person reads. Allowed, as identifiers that keep
 * working and are not words: the `*-wiki` repositories, `project-wiki` (a
 * checkout's role), the API's `/wiki` routes and `wikiContext` field (their
 * former names, accepted beside the new), capability names
 * (`organization:wiki:write`). "notes" in lower case is an ordinary word
 * ("release notes"); "Notes" capitalized is the agent's store, now its
 * working memory.
 */
function strays(text: string): string[] {
  const out: string[] = [];
  const scrubbed = text
    .replace(/[\w.-]+-wiki(?:-[\w]+)?\b/g, '')            // krmax-wiki-8362c77d, project-wiki
    .replace(/organization:wiki:write/g, '')
    .replace(/\bkind: data \| repository \| wiki\b/g, '') // a place kind the sync feed sends: the value keeps its old name
    .replace(/\bwikiContext\b/g, '')
    .replace(/\btasks\/<num>\/notes(?:-agent-N)?\b|\btasks\/[\w<>]+\/notes(?:-agent-\d+)?\b/g, ''); // the page's stored path
  for (const m of scrubbed.matchAll(/.{0,40}\bwikis?\b.{0,40}/gi)) out.push(m[0]);
  for (const m of scrubbed.matchAll(/.{0,40}\bNotes\b.{0,40}/g)) out.push(m[0]);
  for (const m of scrubbed.matchAll(/.{0,30}\b(?:read_wiki|search_wiki|read_notes|update_notes)\b.{0,30}/g)) out.push(m[0]);
  for (const m of scrubbed.matchAll(/.{0,40}\b(?:memories)\b.{0,40}/gi)) out.push(m[0]);
  return out;
}

const profile = { id: 'p', provider: 'mock' } as never;
const links = { task: 'https://tavya.io/acme/web/tasks/7', project: 'https://tavya.io/acme/web', organization: 'https://tavya.io/acme' };
const task = (extra: Record<string, unknown> = {}) => ({ taskId: 'task_7', projectId: 'proj_1', title: 'T', prompt: 'P', project: {}, ...extra }) as never;

/** Every prompt variant an agent may get, rendered whole. */
function renderedPrompts(): Array<[string, string]> {
  const world = (kind: string) => ({ kind, root: '/w', branch: 'b', base: 'main', repos: [
    { name: 'app', repo: 'git@github.com:o/app.git', root: '/w/app', branch: 'b', base: 'main' },
    { name: 'app-wiki', role: 'project-wiki', repo: 'git@github.com:o/app-wiki.git', root: '/w/app-wiki', branch: 'b', base: 'main' }] }) as never;
  const out: Array<[string, string]> = [];
  for (const role of ['do', 'agent', 'responder', 'confirm', 'resolve'] as const)
    for (const kind of ['memory', 'none', 'e2b'])
      for (const longRunning of [false, true])
        out.push([`${role}/${kind}/${longRunning ? 'long' : 'short'}`, assemblePrompt({ profile, role, task: task({ responder: { kind: 'agent' } }),
          world: world(kind), links, longRunning, ...(role === 'agent' ? { ownNotes: { agent: 'agent-1', path: 'tasks/7/notes-agent-1' } } : {}),
          globalInstructions: GLOBAL_INSTRUCTIONS })]);
  out.push(['sub-task', assemblePrompt({ profile, role: 'do', task: task({ parentTaskId: 'task_p' }), world: world('memory'), links,
    siblings: [{ id: 'task_s', title: 'S', num: 3 }] })]);
  return out;
}

/** The Memory blocks of task instructions, over pages of both kinds and a task's working memory. */
const blockDirs = new Map<string, string>();
const contentDirOf = (block: string) => blockDirs.get(block)!;
function memoryBlock(): string {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-rename-'));
  const org = wikiRoot(contentDir, 'organization', 'org_1');
  const proj = wikiRoot(contentDir, 'project', 'proj_1');
  writeWikiPage(org, 'guides/deploy', '---\nname: Deploy\ndescription: How to deploy\n---\nSteps', 'skill');
  writeWikiPage(org, 'people/owner', '---\nname: Owner\ndescription: Who owns it\n---\nAda', 'fact' as never);
  writeWikiPage(proj, 'ops/hosts', '---\nname: Hosts\ndescription: The hosts\n---\nh1', 'memory');
  writeWikiPage(proj, 'tasks/7/notes', notesPageContent({ task: 7, title: 'T', body: 'plan' }), 'memory');
  for (let i = 0; i < 12; i++) writeWikiPage(proj, `features/f${i}`, `---\nname: F${i}\ndescription: d\n---\nx`, 'memory');
  const block = buildWikiPromptContext({ contentDir, organizationId: 'org_1', projectId: 'proj_1', projectWikiCheckout: '/w/app-wiki', builtinInstructions: GLOBAL_INSTRUCTIONS });
  blockDirs.set(block, contentDir);
  return block;
}

/** Every description and parameter description of a tool, as text. */
const toolText = (tool: { name: string; description?: string; parameters?: unknown; inputSchema?: unknown }) =>
  `${tool.description ?? ''}\n${JSON.stringify(tool.parameters ?? tool.inputSchema ?? {})}`;

/** A fake of the platform's operations: records what each tool asked for, answers with it. */
function recordingOps(): { ops: PlatformOps; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const ops = new Proxy({}, { get: (_t, name) => async (...args: unknown[]) => { calls.push([name, ...args]); return { kind: 'memory', asked: [name, ...args] }; } });
  return { ops: ops as PlatformOps, calls };
}

async function mcpClient(tools?: ReadonlySet<string>) {
  const { ops, calls } = recordingOps();
  const server = createPlatformMcpServer(ops, tools ? { tools, structured: true } : {});
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(clientSide);
  return { client, calls };
}

describe('Memory and working memory, as agents read them', () => {
  it('no rendered prompt names the wiki, Notes or a former tool name', () => {
    const found: string[] = [];
    for (const [variant, prompt] of renderedPrompts()) for (const s of strays(prompt)) found.push(`${variant}: …${s}…`);
    const block = memoryBlock();
    for (const s of strays(block)) found.push(`memory block: …${s}…`);
    expect(found).toEqual([]);
    expect(block).toContain('## Organization Memory — skills & facts (titles only; open before relying on one)');
    expect(block).toContain('## Project Memory — skills & facts');
    expect(block).toMatch(/\[Owner\]\(people\/owner\) \(fact\)/);
    expect(block).toContain('their working memory: tasks/<num>/notes');
    const folded = renderWikiToc(listWiki(wikiRoot(contentDirOf(block), 'project', 'proj_1')), { scope: 'project', id: 'proj_1', budget: 1 });
    expect(folded).toContain('read_memory(scope: "project", id: "proj_1", path: "features") lists them all');
    expect(strays(folded)).toEqual([]);
    expect(block).toContain('platform_request PUT /api/organizations/org_1/memory/page or /api/projects/proj_1/memory/page');
    expect(block).not.toContain('Former name');
  });

  it('the long-running texts say working memory, and "memory" alone never means it', () => {
    const own = { agent: 'agent-1', path: 'tasks/7/notes-agent-1' };
    const texts = [LONG_RUNNING_HINT, longRunningGuide(), longRunningGuide(own), longRunningSwitchedText(true), longRunningSwitchedText(false, own),
      WRITE_NOTES_NOW, upkeepText('switched', true), upkeepText('lost', false, 'agent-1'), notesSizeText(60_000),
      briefingText({ messages: [], boundary: 0, number: 2, reason: 'switched', status: '' } as never),
      notesPageContent({ task: 7, title: 'T', body: 'x' }), notesPageContent({ task: 7, body: 'x', agent: 'agent-1' })];
    for (const text of texts) {
      expect(strays(text)).toEqual([]);
      // "memory" is always "working memory" or Memory (the shared store, capitalized).
      for (const m of text.matchAll(/(?:(\w+)\s+)?\bmemory\b/g)) expect(m[1]?.toLowerCase()).toBe('working');
    }
    expect(longRunningGuide()).toContain('update_working_memory');
    expect(longRunningGuide(own)).toContain('read_working_memory(agent)');
    expect(LONG_RUNNING_HINT).toContain('long_running(enabled: true, working_memory)');
  });

  it('the working-memory block of a long-running prompt names the page and the tool to write it', async () => {
    const pin = await notesPinFor({ taskPointerAsync: async () => ({ num: 7 }) } as never, '/nowhere', 'task_7', 'proj_1');
    const empty = pin.section(undefined);
    expect(empty).toBe('## Your working memory (the Memory page tasks/7/notes, as it stood when this session began)\n(empty: write it with update_working_memory)');
    expect(strays(pin.section({ body: 'plan', revision: 'r1' }))).toEqual([]);
  });

  it('no tool an agent is offered describes the wiki or Notes, on any rail', async () => {
    const found: string[] = [];
    const lists: Array<[string, Array<{ name: string; description?: string; parameters?: unknown; inputSchema?: unknown }>]> = [
      ['function', TOOL_SCHEMAS], ['platform', PLATFORM_TOOL_SCHEMAS], ['computerless', COMPUTERLESS_TOOL_SCHEMAS],
      ['mcp', (await (await mcpClient()).client.listTools()).tools],
      ['remote mcp', (await (await mcpClient(new Set(REMOTE_MCP_TOOL_NAMES))).client.listTools()).tools]];
    for (const [rail, tools] of lists)
      for (const tool of tools) {
        if (FORMER.includes(tool.name)) continue; // their whole description is "Former name of …" (below)
        for (const s of strays(toolText(tool))) found.push(`${rail} ${tool.name}: …${s}…`);
      }
    for (const [name, note] of Object.entries(TOOL_NOTES))
      if (!FORMER.includes(name)) for (const s of strays(note.title)) found.push(`note ${name}: ${s}`);
    expect(found).toEqual([]);
  });

  it('the API catalog agents read names Memory\'s routes, not the wiki\'s', () => {
    expect(strays(catalogText())).toEqual([]);
    expect(catalogText()).toContain('/api/projects/:projectId/memory/page');
    expect(catalogText()).toContain('/api/tasks/:task/working-memory');
  });

  it('what a session-size notice and a history answer say', () => {
    const notice = sessionSaveNotice({ details: { tooLarge: { bytes: 2e9, limit: 1e9 } } } as never);
    expect(strays(`${notice.title} ${notice.detail}`)).toEqual([]);
    expect(notice.detail).not.toMatch(/agent’s memory/);
  });
});

describe('the former tool names', () => {
  it('function rails: callable as the new ones, listed nowhere', async () => {
    const names = TOOL_SCHEMAS.map((tool) => tool.name);
    for (const current of CURRENT) expect(names).toContain(current);
    for (const former of FORMER) expect(names).not.toContain(former);
    const requests: unknown[][] = [];
    const handlers = platformToolHandlers({} as never, { taskId: 'task_7', platformRequest: async (...args: unknown[]) => {
      requests.push(args);
      return { path: 'tasks/7/notes', content: 'plan', revision: 'r', exists: true, longRunning: true, kind: 'memory' };
    } } as never);
    const pairs: Array<[string, Record<string, unknown>]> = [
      ['read_wiki', { scope: 'project', id: 'proj_1', path: 'ops' }], ['search_wiki', { scope: 'organization', id: 'org_1', query: 'x', task: '12' }],
      ['read_notes', { agent: 'agent-1' }], ['update_notes', { edits: [{ old: 'a', new: 'b' }] }]];
    for (const [former, args] of pairs) {
      requests.length = 0;
      const old = await handlers[former]!(args);
      const asOld = [...requests];
      requests.length = 0;
      const now = await handlers[MEMORY_TOOL_ALIASES[former as keyof typeof MEMORY_TOOL_ALIASES]]!(args);
      expect(old).toBe(now);
      expect(asOld).toEqual(requests);
    }
    // A stored `memory` entry reads as a fact.
    expect(JSON.parse(await handlers.read_memory!({ scope: 'project', id: 'proj_1' }))).toMatchObject({ kind: 'fact' });
    // Computerless turns (Ask) answer to them too, and never offer them in more_tools.
    const computerless = computerlessToolHandlers({} as never, { taskId: 'task_7', platformRequest: async () => ({}) } as never);
    for (const former of FORMER) expect(computerless[former]).toBeTypeOf('function');
    const ask = new AskToolset(computerless);
    const listing = await ask.call('more_tools', {});
    for (const former of FORMER) expect(listing).not.toContain(former);
    expect(ask.schemas().map((tool) => tool.name)).not.toEqual(expect.arrayContaining(['read_wiki']));
  });

  it('MCP rails list them last, in one line each, and they answer as the new ones', async () => {
    for (const [rail, schemas] of [['platform', PLATFORM_TOOL_SCHEMAS], ['computerless', COMPUTERLESS_TOOL_SCHEMAS]] as Array<[string, ToolSchema[]]>) {
      const names = schemas.map((tool) => tool.name);
      expect(names.slice(-FORMER.length), rail).toEqual(FORMER);
      for (const tool of schemas.slice(-FORMER.length)) {
        const current = MEMORY_TOOL_ALIASES[tool.name as keyof typeof MEMORY_TOOL_ALIASES];
        expect(tool.description).toBe(`Former name of ${current}.`);
        expect(tool.parameters).toEqual(schemas.find((other) => other.name === current)!.parameters);
      }
    }
    for (const tools of [undefined, new Set(REMOTE_MCP_TOOL_NAMES)]) {
      const { client, calls } = await mcpClient(tools);
      const listed = (await client.listTools()).tools;
      expect(listed.slice(-FORMER.length).map((tool) => tool.name)).toEqual(FORMER);
      for (const tool of listed.slice(-FORMER.length)) expect(tool.description).toMatch(/^Former name of \w+\.$/);
      const args: Record<string, Record<string, unknown>> = {
        read_wiki: { scope: 'project', id: 'proj_1', path: 'ops' }, search_wiki: { scope: 'project', id: 'proj_1', query: 'deploy', task: '9' },
        read_notes: { taskId: 'task_7', agent: 'agent-1' }, update_notes: { taskId: 'task_7', edits: [{ old: 'a', new: 'b' }] } };
      for (const former of FORMER) {
        calls.length = 0;
        const old = await client.callTool({ name: former, arguments: args[former] });
        const asOld = [...calls];
        calls.length = 0;
        const now = await client.callTool({ name: MEMORY_TOOL_ALIASES[former as keyof typeof MEMORY_TOOL_ALIASES], arguments: args[former] });
        expect(old.isError).toBeFalsy();
        expect(old).toEqual(now);
        expect(asOld).toEqual(calls);
      }
    }
  });

  it('create_task takes memory_context / memoryContext, and the former wiki_context / wikiContext', async () => {
    const bodies: any[] = [];
    const handlers = platformToolHandlers({} as never, { taskId: 'task_7', projectId: 'proj_1', platformRequest: async (_m: string, _p: string, body?: unknown) => {
      bodies.push(body); return { id: 'task_n' };
    } } as never);
    await handlers.create_task!({ project_id: 'proj_1', prompt: 'a', memory_context: ['[[proj:a]]'] });
    await handlers.create_task!({ project_id: 'proj_1', prompt: 'b', wiki_context: ['[[proj:b]]'] });
    expect(bodies.map((body) => body.wikiContext)).toEqual([['[[proj:a]]'], ['[[proj:b]]']]);
    const { client, calls } = await mcpClient();
    await client.callTool({ name: 'create_task', arguments: { projectId: 'p', title: 't', prompt: 'x', memoryContext: ['[[proj:c]]'] } });
    await client.callTool({ name: 'create_task', arguments: { projectId: 'p', title: 't', prompt: 'x', wikiContext: ['[[proj:d]]'] } });
    expect(calls.filter((call) => call[0] === 'createTask').map((call) => (call[1] as any).wikiContext)).toEqual([['[[proj:c]]'], ['[[proj:d]]']]);
  });

  it('long_running takes working_memory, and the former notes', async () => {
    const requests: unknown[][] = [];
    const handlers = platformToolHandlers({} as never, { taskId: 'task_7', platformRequest: async (...args: unknown[]) => { requests.push(args); return { revision: 'r' }; } } as never);
    await handlers.long_running!({ enabled: true, working_memory: 'plan A' });
    await handlers.long_running!({ enabled: true, notes: 'plan B' });
    expect(requests.filter((r) => r[0] === 'PUT').map((r) => (r[2] as any).content)).toEqual(['plan A', 'plan B']);
  });
});

describe('Memory\'s routes and kinds', () => {
  it('/memory is /wiki and /working-memory is /agent-notes, for every request the gateway routes', () => {
    expect(canonicalApiPath('/api/projects/proj_1/memory')).toBe('/api/projects/proj_1/wiki');
    expect(canonicalApiPath('/api/organizations/org_1/memory/page')).toBe('/api/organizations/org_1/wiki/page');
    expect(canonicalApiPath('/api/projects/proj_1/memory/search')).toBe('/api/projects/proj_1/wiki/search');
    expect(canonicalApiPath('/api/tasks/task_7/working-memory')).toBe('/api/tasks/task_7/agent-notes');
    expect(canonicalApiPath('/api/projects/proj_1/wiki/page')).toBe('/api/projects/proj_1/wiki/page');
    expect(canonicalApiPath('/api/projects/proj_1/memoryx')).toBe('/api/projects/proj_1/memoryx');
    expect(routedUrl('/api/projects/p/memory/search?q=x')!.pathname).toBe('/api/projects/p/wiki/search');
    expect(routedUrl('/api/projects/p/memory/search?q=x')!.search).toBe('?q=x');
  });

  it('a write of kind fact or memory stores a MEMORY.md page, read back as a fact', () => {
    expect(storedEntryKind('fact')).toBe('memory');
    expect(storedEntryKind('memory')).toBe('memory');
    expect(storedEntryKind('skill')).toBe('skill');
    expect(storedEntryKind(undefined)).toBe('skill');
    expect(entryKindLabel('memory')).toBe('fact');
    expect(entryKindLabel('skill')).toBe('skill');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-kind-'));
    writeWikiPage(root, 'a/fact', '---\nname: A\n---\nx', storedEntryKind('fact'));
    writeWikiPage(root, 'a/memory', '---\nname: B\n---\nx', storedEntryKind('memory'));
    expect(fs.existsSync(path.join(root, 'a/fact/MEMORY.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'a/memory/MEMORY.md'))).toBe(true);
    expect(readWikiPage(root, 'a/fact')!.kind).toBe('memory');
    expect(listWiki(root).children![0]!.children!.map((entry) => entry.kind)).toEqual(['memory', 'memory']);
    expect(JSON.parse(wikiToolAnswer(readWikiPage(root, 'a/fact')))).toMatchObject({ kind: 'fact' });
  });
});

/**
 * What the console shows, read from its sources: text between tags, the
 * attributes people read (title, aria-label, placeholder, alt) and the strings
 * given to toast/confirm/conceptTip and to label/title/hint/empty fields. Code
 * (class names, ids, routes, identifiers) is not copy and is left out.
 */
function consoleCopy(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
  const copy: string[] = [];
  // A text node holds no code: a stretch with an expression, a quote or an assignment is JavaScript between `=>` and `<`.
  for (const m of code.matchAll(/>([^<>]+)</g)) if (!/\$\{|['`;={}[\]]/.test(m[1]!)) copy.push(m[1]!);
  // In an attribute, an expression counts only for the strings it may show (`${open ? 'Open' : 'Close'}`).
  const shown = (text: string) => text.replace(/\$\{([^}]*)\}/g, (_, expr: string) => [...expr.matchAll(/'([^']*)'/g)].map((q) => q[1]).join(' '));
  for (const m of code.matchAll(/\b(?:title|aria-label|placeholder|alt)=\\?"([^"\\]*)/g)) copy.push(shown(m[1]!));
  // Every tooltip helper (policyTip, conceptTip(id, extra), effortTip…) takes its words as a string.
  for (const m of code.matchAll(/\b(?:toast|confirm|alert|\w*Tip\((?:\s*'[\w-]*'\s*,)?|label:|title:|hint:|empty:|tip:)\s*\(?\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g)) copy.push(m[2]!);
  return copy;
}
// The person's own private notes on a task (never sent to an agent) keep their name.
const PERSONS_NOTES = /^\s*(?:Notes|Notes saved)\s*$/;

describe('Memory, as people read the console and the docs', () => {
  it('no console copy says wiki or Notes (except a person\'s private task notes)', () => {
    for (const file of ['web/app.js', 'web/file-view.js', 'web/site.js', 'web/index.html']) {
      const flagged = consoleCopy(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'))
        .filter((text) => !PERSONS_NOTES.test(text))
        // The glossary's "Also" column names former names on purpose, so a search for them finds the new word.
        .map((text) => text.replace(/\b(?:wiki|Notes) \(its former name\)/g, ''))
        .flatMap(strays);
      expect(flagged, file).toEqual([]);
      // A fact's kind is shown as Fact, never as the store's name.
      expect(fs.readFileSync(path.join(__dirname, '..', file), 'utf8').match(/=== 'memory' \? '(?:Memory|memory)'/g), file).toBeNull();
      // Nothing the console says or sends names a former tool.
      expect(fs.readFileSync(path.join(__dirname, '..', file), 'utf8').match(/\b(?:read_wiki|search_wiki|read_notes|update_notes)\b/g), file).toBeNull();
    }
  });

  it('the role editor\'s capability labels and refusals say Memory', () => {
    const shown = CAPABILITY_GROUPS.flatMap((group) => [group.label, group.description, ...group.capabilities.flatMap((c) => [c.label, c.description])]);
    expect(shown.flatMap(strays)).toEqual([]);
    expect(strays(ORGANIZATION_WIKI_WRITE_DENIED)).toEqual([]);
  });

  it('the public docs say Memory and working memory', () => {
    const docs = path.join(__dirname, '../web/docs');
    for (const name of fs.readdirSync(docs).filter((file) => file.endsWith('.md'))) {
      expect(strays(fs.readFileSync(path.join(docs, name), 'utf8')), name).toEqual([]);
    }
  });

  it('the guard sees copy where it is (so an empty result means something)', () => {
    expect(consoleCopy('`<h2>Project wiki</h2><button title="Open the wiki">x</button>`; toast(\'Notes saved\'); policyTip(\'Open with read_wiki\'); conceptTip(\'files\', \'In the wiki\')'))
      .toEqual(['Project wiki', 'x', 'Open the wiki', 'Notes saved', 'Open with read_wiki', 'In the wiki']);
    expect(consoleCopy('`<div class="wiki-pane" id="wiki-nav"></div>`; const wikiView = 1;').flatMap(strays)).toEqual([]);
  });
});
