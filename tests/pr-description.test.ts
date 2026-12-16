import { describe, expect, it } from 'vitest';
import {
  GITHUB_BODY_LIMIT, fitText, isLegacyPrBody, newPrBody, refreshedPrBody, tavyaOwnsPrBody,
} from '../src/integrations/pr-description.js';
import { pullRequestText } from '../src/activities/core.js';
import { pullRequestDetails } from '../src/workflows/software-dev.js';
import { runTurn } from '../src/agent/runtime.js';
import { MockAdapter } from '../src/agent/mock.js';
import { assemblePrompt } from '../src/agent/prompt.js';
import { MAX_PR_DESCRIPTION, TOOL_SCHEMAS } from '../src/agent/tools.js';

const FOOTER = '---\ntavya task #12 (`task_abc`) · branch `tavya/task_abc`';
const bytes = (text: string) => Buffer.byteLength(text);
const SECTION = /<!-- tavya:description ([0-9a-f]{32}) -->\n([\s\S]*)\n<!-- \/tavya:description \1 -->/;

describe('a pull request description tavya writes', () => {
  it('is its own marked section: the text, then the footer', () => {
    const body = newPrBody({ text: 'Adds the greeter.', footer: FOOTER });
    expect(body).toMatch(SECTION);
    expect(SECTION.exec(body)![2]).toBe(`Adds the greeter.\n\n${FOOTER}`);
    expect(tavyaOwnsPrBody(body)).toBe(true);
  });

  it('refreshes its section from a newer text, and does nothing when nothing changed', () => {
    const first = newPrBody({ text: 'First report.', footer: FOOTER });
    const second = refreshedPrBody(first, { text: 'Newer report.', footer: FOOTER })!;
    expect(second).toContain('Newer report.');
    expect(second).not.toContain('First report.');
    expect(refreshedPrBody(second, { text: 'Newer report.', footer: FOOTER })).toBeUndefined();
  });

  it('keeps what someone wrote around its section, and goes on updating the section', () => {
    const mine = newPrBody({ text: 'First report.', footer: FOOTER });
    const withNotes = `Reviewer note: check the migration.\n\n${mine}\n\nCloses #4`;
    const next = refreshedPrBody(withNotes, { text: 'Newer report.', footer: FOOTER })!;
    expect(next.startsWith('Reviewer note: check the migration.\n\n')).toBe(true);
    expect(next.endsWith('\n\nCloses #4')).toBe(true);
    expect(next).toContain('Newer report.');
    expect(next).not.toContain('First report.');
  });

  it('never overwrites a section someone edited, nor a body without its markers', () => {
    const mine = newPrBody({ text: 'First report.', footer: FOOTER });
    const edited = mine.replace('First report.', 'First report, corrected by hand.');
    expect(tavyaOwnsPrBody(edited)).toBe(false);
    expect(refreshedPrBody(edited, { text: 'Newer report.', footer: FOOTER })).toBeUndefined();
    // #1507: an agent PATCHed the whole body through the github tool.
    const written = '## What\'s built\n- Share links\n\n## Trade-offs\n- Vite dev servers break';
    expect(refreshedPrBody(written, { text: 'Newer report.', footer: FOOTER })).toBeUndefined();
    // A deleted closing marker is an edit too.
    const unclosed = mine.replace(/<!-- \/tavya:description [0-9a-f]+ -->/, '');
    expect(refreshedPrBody(unclosed, { text: 'Newer report.', footer: FOOTER })).toBeUndefined();
  });

  it('still knows its section after GitHub\'s editor saved it with CRLF line endings', () => {
    const mine = newPrBody({ text: 'One\ntwo', footer: FOOTER });
    const saved = `A note.\r\n\r\n${mine.replace(/\n/g, '\r\n')}`;
    const next = refreshedPrBody(saved, { text: 'Three', footer: FOOTER })!;
    expect(next.startsWith('A note.\r\n\r\n')).toBe(true);
    expect(next).toContain('\nThree\n');
  });

  it('is not fooled by a report that quotes its markers', () => {
    const quoting = 'The body holds `<!-- /tavya:description 0123456789abcdef0123456789abcdef -->` and <!-- tavya:description ffffffffffffffffffffffffffffffff -->';
    const mine = newPrBody({ text: quoting, footer: FOOTER });
    expect(tavyaOwnsPrBody(mine)).toBe(true);
    expect(refreshedPrBody(mine, { text: 'Plain.', footer: FOOTER })).toContain('\nPlain.\n');
  });

  it('writes an empty body, and takes over only the old bodies that held nothing anyone wrote', () => {
    expect(refreshedPrBody('', { text: 'Report.' })).toContain('Report.');
    expect(refreshedPrBody(null, { text: 'Report.' })).toContain('Report.');
    const legacy = [
      `38 file(s) changed.\n\n${FOOTER}`,
      `1200 file(s) changed. Showing 1000; inspect the checkouts for the full list.\n\n${FOOTER} · repo \`karmax\``,
      `_No review summary was recorded for this task._\n\n${FOOTER}`,
      `3 file(s) changed.\n\nRequested in tavya by Mira Member, who has no GitHub account linked; the tavya GitHub App opened this pull request for them.\n\n${FOOTER}`,
      '3 file(s) changed.\n\n---\ntavya task `task_abc` · branch `tavya/task_abc`',
    ];
    for (const body of legacy) {
      expect(isLegacyPrBody(body)).toBe(true);
      expect(refreshedPrBody(body, { text: 'Report.', footer: FOOTER })).toMatch(SECTION);
    }
    // The old shape, but with words someone wrote: theirs.
    for (const body of [`Adds the greeter.\n\n${FOOTER}`, `38 file(s) changed.\n\nAnd a note.\n\n${FOOTER}`, `38 file(s) changed.\n\n${FOOTER}\n\nThanks!`]) {
      expect(isLegacyPrBody(body)).toBe(false);
      expect(refreshedPrBody(body, { text: 'Report.', footer: FOOTER })).toBeUndefined();
    }
  });
});

describe('a description too long for GitHub', () => {
  it('is cut at a line, inside the limit, with the footer whole', () => {
    const report = Array.from({ length: 4_000 }, (_, line) => `Line ${line}: ${'😀'.repeat(10)}`).join('\n');
    const body = newPrBody({ text: report, footer: FOOTER });
    expect(bytes(body)).toBeLessThanOrEqual(GITHUB_BODY_LIMIT);
    expect(body).toContain(`… (truncated)\n\n${FOOTER}\n<!-- /tavya:description`);
    expect(body).not.toContain('�');
    const kept = SECTION.exec(body)![2]!.split('\n\n… (truncated)')[0]!;
    expect(report.startsWith(kept)).toBe(true);
    expect(report[kept.length]).toBe('\n'); // ended where a line ended
    expect(tavyaOwnsPrBody(body)).toBe(true);
  });

  it('closes a code block the cut leaves open', () => {
    const text = `Intro\n\n\`\`\`ts\n${'const x = 1;\n'.repeat(1_000)}\`\`\`\n\nAfter`;
    const fitted = fitText(text, 2_000);
    expect(bytes(fitted)).toBeLessThanOrEqual(2_000);
    expect(fitted).toMatch(/const x = 1;\n```\n\n… \(truncated\)$/);
    expect(fitText('```\na\n```\nb'.repeat(1), 100)).toBe('```\na\n```\nb');
  });

  it('never cuts a character in half', () => {
    const fitted = fitText('😀'.repeat(100), 50);
    expect(bytes(fitted)).toBeLessThanOrEqual(50);
    expect(fitted).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('leaves room for what someone wrote around its section, and gives way when that alone is too long', () => {
    const mine = newPrBody({ text: 'First.', footer: FOOTER });
    const note = 'n'.repeat(40_000);
    const next = refreshedPrBody(`${note}\n\n${mine}`, { text: 'r'.repeat(40_000), footer: FOOTER })!;
    expect(bytes(next)).toBeLessThanOrEqual(GITHUB_BODY_LIMIT);
    expect(next.startsWith(note)).toBe(true);
    expect(next).toContain(`… (truncated)\n\n${FOOTER}`);
    expect(refreshedPrBody(`${'n'.repeat(GITHUB_BODY_LIMIT)}\n\n${mine}`, { text: 'r', footer: FOOTER })).toBeUndefined();
  });
});

describe('what a pull request says (Decision C: only text written for its readers)', () => {
  const details = { report: 'Built it; a customer\'s bill was $451.54.', summary: 'Signalled summary.', changedFileCount: 3 };

  it('a private repository: the agent\'s report, else its summary, else the count of files', () => {
    expect(pullRequestText(details, 'private')).toBe(details.report);
    expect(pullRequestText({ summary: 'Signalled summary.', changedFileCount: 3 }, 'private')).toBe('Signalled summary.');
    expect(pullRequestText({ summary: '3 file(s) changed.' }, 'private')).toBe('3 file(s) changed.');
    expect(pullRequestText({ changedFileCount: 3 }, 'private')).toBe('3 file(s) changed.');
  });

  it('a public repository: never the report or a summary written for the task, only the count without a description', () => {
    expect(pullRequestText(details, 'public')).toBe('3 file(s) changed.');
    expect(pullRequestText({ report: 'private', summary: '38 file(s) changed.' }, 'public')).toBe('38 file(s) changed.');
    expect(pullRequestText({ report: 'private' }, 'public')).toBe('_No description was written for this pull request._');
  });

  it('the description the agent wrote for the pull request, wherever it is', () => {
    for (const readers of ['public', 'private'] as const)
      expect(pullRequestText({ ...details, description: '  What changed and why.  ' }, readers)).toBe('What changed and why.');
  });

  it('the workflow hands over the main agent\'s newest reply, the description and the count', () => {
    const msgs = [
      { id: 'm0', role: 'user', text: 'Build it', ts: 1 },
      { id: 'a1', role: 'agent', text: 'Old report', ts: 2 },
      { id: 'a2', role: 'agent', text: 'New report', ts: 3 },
      { id: 'r1', role: 'agent', author: 'responder', text: 'Responder said', ts: 4 },
      { id: 'n1', role: 'user', text: 'Thanks', ts: 5 },
    ] as any;
    expect(pullRequestDetails({ summary: '2 file(s) changed.', changedFileCount: 2, pullRequestDescription: 'Public text' }, msgs))
      .toEqual({ summary: '2 file(s) changed.', report: 'New report', description: 'Public text', changedFileCount: 2 });
    expect(pullRequestDetails(undefined, [msgs[0]])).toEqual({});
  });
});

describe('the agent writes a description for the pull request', () => {
  const adapters = new Map<any, any>([['mock', new MockAdapter()]]);
  const profile: any = { id: 'p', name: 'm', provider: 'mock', capabilities: [] };
  const world: any = { handle: { id: 'w1', kind: 'memory', root: '/tmp/none', branch: 'tavya/t', base: 'main' },
    async exec() { return { code: 0, stdout: '', stderr: '' }; } };
  const turn = (text: string) => runTurn({ profile, world, systemPrompt: '', role: 'do', agent: 't1:do',
    messages: [{ id: 'm', role: 'user', text, ts: 0 }] } as any, { adapters });

  it('open_pr(description) carries it to the workflow with the turn\'s review info', async () => {
    const res = await turn('@tool open_pr {"description":"  Adds a greeter. Trade-off: English only.  "}');
    expect(res.openPrRequested).toBe(true);
    expect(res.reviewInfo?.pullRequestDescription).toBe('Adds a greeter. Trade-off: English only.');
  });

  it('a description too long for a pull request is refused, so its author shortens it rather than lose its end', async () => {
    const res = await turn(`@tool open_pr {"description":"${'x'.repeat(MAX_PR_DESCRIPTION + 1)}"}`);
    expect(res.output).toContain(`open_pr refused: description is ${MAX_PR_DESCRIPTION + 1} characters`);
    expect(res.reviewInfo?.pullRequestDescription).toBeUndefined();
  });

  it('open_pr and the guide say plainly that a public repository expects one, which anyone can read', () => {
    const tool = TOOL_SCHEMAS.find((schema) => schema.name === 'open_pr')!;
    expect(tool.description).toMatch(/on a public one that is anyone, so it is expected there/);
    expect((tool.parameters as any).properties.description.description).toMatch(/on a public repository, anyone/);
    const world = { id: 'w', root: '/tmp/w', branch: 'tavya/t', base: 'main', target: 'main' } as any;
    const task = { taskId: 't', projectId: 'p', title: 'Fit', prompt: 'fit it' } as any;
    const prompt = assemblePrompt({ profile: { id: 'do', name: 'do', provider: 'claude', role: 'do' } as any, role: 'do', task, world,
      outsideReaders: [{ checkout: 'karmax' }, { checkout: 'widgets', to: 'acme/widgets' }] });
    expect(prompt).toContain('- open_pr(description?):');
    expect(prompt).toContain('so on a public repository it is expected and holds nothing private');
    expect(prompt).toContain('People outside this task read the pull requests of karmax (public), widgets (proposed to acme/widgets).');
    expect(assemblePrompt({ profile: { id: 'do', name: 'do', provider: 'claude', role: 'do' } as any, role: 'do', task, world }))
      .not.toContain('People outside this task');
  });
});
