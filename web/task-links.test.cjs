// A wiki page or a place in Files that a task's message links without naming a
// view opens on that task's (attempt's) branch: the link is drawn with
// `from=<task>`, never by rewriting the message, and a link that names a view
// keeps it (wiki features/agent-links § Task links).
// Run: node web/task-links.test.cjs
const fs = require('fs');
const path = require('path');
require('./markdown.js');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0, i = src.indexOf(') {', start) + 2;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`unterminated ${name}`);
}
function extractConst(name) {
  const start = src.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`${name} not found`);
  return src.slice(start, src.indexOf(';', start) + 1).replace(/^const /, '');
}

global.S = {
  organizations: [{ id: 'org_acme', name: 'Acme Inc', slug: 'acme' }],
  projects: [{ id: 'proj_site', name: 'Web Site', organizationId: 'org_acme' }, { id: 'proj_api', name: 'Api', organizationId: 'org_acme' }],
  tasks: [{ id: 'task_a1', num: 12, projectId: 'proj_site' }],
  attemptGroup: null,
};
global.location = { href: 'https://tavya.io/acme/web-site/tasks/12', origin: 'https://tavya.io', pathname: '/acme/web-site/tasks/12', search: '' };
global.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
global.safeHref = (href) => href;
global.projectRoute = (pid, tab) => `/acme/${pid === 'proj_site' ? 'web-site' : 'api'}/${tab}`;
global.markdownEnabled = () => true;
global.withMessageForms = (html) => html;
global.mathjaxEnabled = () => false;
for (const name of ['TASK_TABS', 'TASK_TAB_ALIASES', 'DEFAULT_LIST_QUERY', 'ORG_VIEWS', 'PROJECT_SCOPED_TABS', 'MEMORY_SEGMENT', 'FORMER_MEMORY_SEGMENT', 'projectTabOf']) eval(extractConst(name));
for (const fn of ['taskTabOf', 'slugify', 'orgSlug', 'organizationBySlug', 'orgMemorySegment', 'orgView', 'projectBySlug', 'decodeRoutePart', 'fileRouteTarget',
  'wikiViewFromQuery', 'filesViewFromQuery', 'attemptFromQuery', 'parseRoute', 'appRoutePath', 'renderMarkdown', 'highlightFences', 'renderMessageBody', 'renderConversationText', 'plainWithFormBlocks',
  'renderAgentMessageBody', 'annotateWorldFileLinks', 'decodeMarkdownAttribute', 'citedFileRaw', 'worldFileTarget', 'worldFileHref', 'worldWikiHref',
  'worldFileAnchor', 'fileTargetQuery', 'taskFileAddress', 'taskRecord', 'taskProjectId', 'taskLinkKey', 'taskLinkWriter', 'messageLinkWriter', 'taskLinkHref', 'withTaskLinks', 'wikiRoute',
  'filesViewQuery']) eval(extractFn(fn));
global.taskUrl = (id) => `/acme/web-site/tasks/${id}`;

let pass = 0, fail = 0;
const eq = (actual, expected, msg) => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else { fail++; console.error(`FAIL: ${msg}\n  expected ${JSON.stringify(expected)}\n  got      ${JSON.stringify(actual)}`); }
};
const hrefs = (html) => [...String(html).matchAll(/<a href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

const v = { taskId: 'task_a1', num: 12, projectId: 'proj_site' };
const writer = taskLinkWriter(v);
eq(writer, { key: '12', projectId: 'proj_site' }, 'the principal attempt is its task number');

// ── A bare wiki or Files link names its writer; everything else is as written
eq(taskLinkHref('https://tavya.io/acme/web-site/wiki#guides/deploy', writer), 'https://tavya.io/acme/web-site/wiki?from=12#guides/deploy',
  'a wiki page, absolute');
eq(taskLinkHref('/acme/web-site/files/site/src/app.ts#L4', writer), '/acme/web-site/files/site/src/app.ts?from=12#L4', 'a file in Files, a path');
eq(taskLinkHref('https://tavya.io/acme/web-site/wiki?branch=main#guides/deploy', writer), 'https://tavya.io/acme/web-site/wiki?branch=main#guides/deploy',
  'an explicit branch — even the default — is left exactly as written');
eq(taskLinkHref('https://tavya.io/acme/web-site/files/x?task=7', writer), 'https://tavya.io/acme/web-site/files/x?task=7', 'an explicit task too');
eq(taskLinkHref('https://tavya.io/acme/api/wiki#a', writer), 'https://tavya.io/acme/api/wiki#a', 'another project has no branch of this task');
eq(taskLinkHref('https://tavya.io/acme/web-site/tasks/3', writer), 'https://tavya.io/acme/web-site/tasks/3', 'a task page is not a branch view');
eq(taskLinkHref('https://github.com/acme/site', writer), 'https://github.com/acme/site', 'another site');
eq(taskLinkHref('https://tavya.io/acme/web-site/wiki#a', null), 'https://tavya.io/acme/web-site/wiki#a', 'a person\'s message has no writer');

// ── An attempt other than the principal is named by its id
S.attemptGroup = { principalAttemptId: 'task_a1', attempts: [{ id: 'task_a1', projectId: 'proj_site' }, { id: 'task_a2', projectId: 'proj_site' }] };
eq(taskLinkWriter({ taskId: 'task_a2', num: 12, projectId: 'proj_site' }), { key: 'task_a2', projectId: 'proj_site' }, 'attempt 2 by its id');
eq(taskLinkHref('/acme/web-site/wiki#a', taskLinkWriter({ taskId: 'task_a2', num: 12 })), '/acme/web-site/wiki?from=task_a2#a', '…so its link opens its branch');

// ── Drawn in an agent's message, Markdown or plain; the stored text is untouched
const text = 'See [the guide](https://tavya.io/acme/web-site/wiki#guides/deploy), [main](https://tavya.io/acme/web-site/wiki?branch=main#guides/deploy) and [#3](https://tavya.io/acme/web-site/tasks/3).';
const drawn = renderAgentMessageBody(text, v);
eq(hrefs(drawn), ['https://tavya.io/acme/web-site/wiki?from=12#guides/deploy', 'https://tavya.io/acme/web-site/wiki?branch=main#guides/deploy',
  'https://tavya.io/acme/web-site/tasks/3'], 'Markdown: the bare wiki link opens on the writer\'s branch, the others as written');
eq(/data-app-link/.test(drawn), true, 'it still routes in place');
global.markdownEnabled = () => false;
eq(hrefs(renderAgentMessageBody(text, v))[0], 'https://tavya.io/acme/web-site/wiki?from=12#guides/deploy', 'plain text: the same');
global.markdownEnabled = () => true;
eq(text.includes('from='), false, 'the message itself is never rewritten');

// ── A link from another task's message resolves against that task, not the reader's
eq(withTaskLinks('<a href="https://tavya.io/acme/web-site/wiki#a">a</a>', { key: 'task_other' }), '<a href="https://tavya.io/acme/web-site/wiki?from=task_other#a">a</a>',
  'a message another task sent names that task (by id: its project is checked by the server)');
eq(withTaskLinks('<a href="https://tavya.io/acme/web-site/wiki#a">a</a>', { key: '7' }), '<a href="https://tavya.io/acme/web-site/wiki#a">a</a>',
  'a bare number without its project could name another project\'s task: left alone');

// ── A wiki file the agent cites by path opens the same way
eq(worldWikiHref({ path: '/w/project-wiki/guides/deploy/SKILL.md' }, { ...v, worldWiki: 'project-wiki' }), '/acme/web-site/wiki?from=12#guides%2Fdeploy',
  'a cited wiki file is a `from` link, so it falls back once the task lands');

// ── Routes: `from` is a view of its own, read back from the URL
eq(wikiRoute('proj_site', 'from:12', 'a/b'), '/acme/web-site/wiki?from=12#a%2Fb', 'wiki route');
eq(filesViewQuery('from:task_a2', '?'), '?from=task_a2', 'files query');
eq(parseRoute('/acme/web-site/wiki?from=12').wikiView, 'from:12', 'wiki view from the URL');
eq(parseRoute('/acme/web-site/files/site?from=12').filesView, 'from:12', 'files view from the URL');
eq(parseRoute('/acme/web-site/files/site?task=3&from=12').filesView, 'task:3', 'an explicit view wins over from');

// A message another task sent here links that task's pages; its review of
// this task (a live Review's comment) is about this task, so it links this one's.
eq(messageLinkWriter({ id: 'u-1', role: 'user', author: 'task:task_parent' }, v), { key: 'task_parent' }, 'another task\'s message: its pages');
eq(messageLinkWriter({ id: 'review-7', role: 'user', author: 'task:task_parent' }, v), { key: '12', projectId: 'proj_site' }, 'a review of this task: this task\'s pages');
eq(messageLinkWriter({ id: 'review-7', role: 'user' }, v), null, 'a person\'s message: no task');
eq(messageLinkWriter({ id: 'review-note-7', role: 'system', author: 'task:task_parent' }, v), null, 'a note: no task');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
