// Regression coverage for the provider-native conversation timeline.
// Run: node web/conversation.test.cjs
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  const open = src.indexOf('{', start);
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

global.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
global.renderMessageImages = () => '';
global.messageShowTabHtml = () => ''; // Show tab: web/show-tab.browser.test.cjs
global.policyTip = (text) => `<button type="button" class="info-dot" title="${global.esc(text)}">ⓘ</button>`;
// Markdown/copy are exercised by markdown.test.cjs; here we pin the plain path so
// these assertions stay about the timeline, not the message body renderer.
global.markdownEnabled = () => false;
let mathPreference = true;
global.mathjaxEnabled = () => mathPreference;
global.renderMessageBody = (t) => global.esc(t);
global.messageCopyButton = () => '';
global.messageForkButton = () => '';
global.hostLocal = () => true;
global.siteName = () => 'tavya';
global.ICON = { more: '<svg></svg>', form: '<svg data-icon="file"></svg>', reply: '<svg data-icon="reply"></svg>' };
global.STATUS_SECTIONS = [['you', 'Needs you'], ['answers', 'Answers'], ['info', 'Info'], ['work', "Agent's work"]];
global.taskRecord = () => ({ projectId: 'project-1' });
global.projectById = () => ({ id: 'project-1', organizationId: 'org-1' });
global.organizationById = () => ({ id: 'org-1' });
global.currentOrg = () => ({ id: 'org-1' });
global.globalRoute = () => '/org/settings';
// Every plan switched on: the lists as an organization that has them all sees them.
global.PLAN_FLAGS = { harness: {}, key: {}, opencode: {} };
global.featureOn = () => true;
for (const name of ['SUBSCRIPTION_LOGINS', 'ALL_API_KEY_PROVIDERS', 'apiKeyProviders', 'INSTALLATION_PLACES']) eval(`${src.match(new RegExp(`const ${name} = [^\\n]*`))[0]} global.${name} = ${name};`);
global.projectRoute = () => '/org/project/settings';
global.taskUrl = (id) => `/acme/app/tasks/${id}`;
global.appRoutePath = () => null; // web/app-links.test.cjs covers it
const preferences = new Map();
global.localStorage = {
  getItem: (key) => preferences.has(key) ? preferences.get(key) : null,
  setItem: (key, value) => preferences.set(key, value),
};
global.S = {
  projectId: 'project-1',
  token: 'session-token',
  user: { id: 'user-1' },
  view: { taskId: 'task-1', worldPath: '/work/task-1' },
  taskEvents: [
    { seq: 1, ts: 1710000001000, type: 'agent.activity', payload: { role: 'do', turnId: 'turn-1', id: 'turn', kind: 'turn', phase: 'started', title: 'Agent started working' } },
    { seq: 2, ts: 1710000002000, type: 'agent.activity', payload: { role: 'do', turnId: 'turn-1', id: 'cmd', kind: 'command', phase: 'started', title: 'npm test' } },
    { seq: 3, ts: 1710000003000, type: 'agent.activity', payload: { role: 'do', turnId: 'turn-1', id: 'cmd', kind: 'command', phase: 'completed', title: 'npm test', detail: '12 passed' } },
    { seq: 4, ts: 1710000004000, type: 'agent.activity', payload: { role: 'do', turnId: 'turn-1', attempt: 1, id: 'reply', kind: 'message', phase: 'completed', title: 'All done' } },
  ],
  meta: { explanationsEnabled: true },
  explanationSettings: { model: 'google/gemini-3.6-flash' },
  explanationPending: {},
  explanationErrors: {},
};

global.DEFAULT_EXPLANATION_SETTINGS = { model: 'google/gemini-3.6-flash' };
for (const fn of ['wikiMarkdownCodeRanges', 'wikiRefMatches', 'wikiRefHref', 'withWikiRefLinks', 'safeHref', 'attachmentUrl', 'formatAttachmentBytes', 'keptInFiles', 'keptFileHref', 'renderMessageFiles', 'messageEvidenceHtml', 'conversationTextKey', 'unreadTurns', 'stepTurn', 'stepKey', 'conversationEntries', 'setupStep', 'setupEnded', 'setupGroupEntries', 'setupRunState', 'setupRestore', 'setupCause', 'setupOutput', 'setupWhatHtml', 'setupPhaseText', 'setupOwnsError', 'setupGroupHtml', 'setupFixesHtml', 'entryMessageId', 'bookmarkOf', 'bookmarkedBy', 'bookmarkMark', 'conversationBookmarks', 'bookmarkNavHtml', 'withRolePrompt', 'conversationTime', 'conversationTimeHtml', 'worldFileTarget', 'fileTargetQuery', 'taskFileAddress', 'worldFileHref', 'worldWikiHref', 'worldFileAnchor', 'wikiRoute', 'decodeMarkdownAttribute', 'citedFileRaw', 'taskProjectId', 'taskLinkKey', 'taskLinkWriter', 'taskLinkHref', 'messageLinkWriter', 'withTaskLinks', 'renderConversationText', 'plainWithFormBlocks', 'annotateWorldFileLinks', 'renderAgentMessageBody', 'explanationModelLabel', 'explanationsEnabled', 'texToggleHtml', 'hasMath', 'plainError', 'permissionSentence', 'plainTaskError', 'stuckProviderStop', 'toolsDidNotStart', 'storageFull', 'namedPlaces', 'setupFixes', 'setupFix', 'setupFixHtml', 'fixesHtml', 'addLoginFix', 'addAccountHref', 'providerBillingFix', 'planRenewFix', 'reportErrorHtml', 'taskErrorHtml', 'explainMessageAffordance', 'sharedConversation', 'hasCalledAgents', 'participantLabelOf', 'messageOrigin', 'messageSpeaker', 'recipientLabel', 'recipientsHtml', 'formEntryKey', 'formContext', 'askClosedHtml', 'withMessageForms', 'waitDismissHtml', 'todoDismissTip', 'statusBackLink', 'parseStatusQuote', 'statusSectionLabel', 'statusQuoteHtml', 'formAnswerRef', 'formAnswerRefHtml', 'askDecision', 'renderConversationEntry']) eval(extractFn(fn));

let pass = 0;
let fail = 0;
const ok = (condition, message) => condition ? pass++ : (fail++, console.error('FAIL:', message));
const transcript = {
  role: 'do',
  messages: [
    { id: 'u1', role: 'user', text: 'Please run the tests', ts: 1710000000000,
      files: [{ id: 'a'.repeat(64), name: 'brief.pdf', mediaType: 'application/pdf', bytes: 2048 }] },
    { id: 'a1', role: 'agent', text: 'The workflow copy need not text-match', ts: 2,
      sourceActivity: { turnId: 'turn-1', id: 'reply', attempt: 1 } },
  ],
};
const entries = conversationEntries(transcript);
ok(entries.length === 4, 'start/completed command updates collapse and stored final reply is de-duplicated');
ok(entries.filter((e) => e.activity?.id === 'cmd').length === 1, 'one command row remains');
ok(entries.find((e) => e.activity?.id === 'cmd')?.activity.phase === 'completed', 'command row carries final status');
ok(entries[0].message?.role === 'user', 'the real user prompt stays first');
const html = entries.map(renderConversationEntry).join('');
ok(html.includes('You') && html.includes('Please run the tests'), 'user message is visibly attributed');
ok(html.includes('brief.pdf') && html.includes('2 KB'), 'ordinary file attachments render with their name and size');
// A person's [[wiki]] reference opens its page, as in the box it was written in; one in code stays text.
const wikiSaid = renderConversationEntry(conversationEntries({ role: 'do', messages: [{ id: 'u2', role: 'user', text: 'See [[proj:ops/ci]] not `[[proj:x]]`', ts: 3 }] })
  .find((entry) => entry.message?.id === 'u2'));
ok(wikiSaid.includes('<a href="/org/project/settings#ops%2Fci" class="wiki-ref-link" data-app-link>[[proj:ops/ci]]</a>')
  && !wikiSaid.includes('>[[proj:x]]</a>'), 'a person\'s [[proj:…]] reference links to its wiki page');
// A reply to a Status item (wiki features/task-status § Reply): its quote links to the item; the reference is the agent's.
const statusReply = { id: 'u3', role: 'user', ts: 4, text: '> Re: Status · answers · q-db — Which <database>?\n> We picked Postgres.\n\nGo **ahead**.' };
const replied = (v, extra = {}) => renderConversationEntry({ ...conversationEntries({ role: 'do', messages: [statusReply] }).find((entry) => entry.message?.id === 'u3'), ...extra }, v);
const onCard = { todos: { items: [{ id: 'q-db', title: 'Which <database>?' }] } };
ok(/<button type="button" class="status-quote" data-status-item="q-db" title="Open in Status">/.test(replied(onCard)), 'the quote opens its item on this card');
ok(replied(onCard).includes('<span class="status-quote-ref">Answers</span><span class="status-quote-title">Which &lt;database&gt;?</span>')
  && replied(onCard).includes('<span class="status-quote-excerpt">We picked Postgres.</span>'), 'section, title and first words, escaped');
ok(!replied(onCard).includes('Re: Status') && !replied(onCard).includes('q-db —') && replied(onCard).includes('Go **ahead**.'), 'the words follow; the reference line is not shown');
ok(/<div class="status-quote">/.test(replied({ todos: { items: [] } })), 'an item no longer on the card: the quote, not a link');
ok(/<div class="status-quote">/.test(replied(onCard, { inherited: true })), 'in a fork\'s inherited part: the source task\'s item, not a link');
ok(!renderConversationEntry({ type: 'message', message: { ...statusReply, role: 'agent' } }, onCard).includes('status-quote'), 'only a person\'s message is a reply');
ok(html.includes('npm test') && html.includes('completed'), 'agent action and its state are visible');
ok(html.includes('<time'), 'timestamps are rendered');
ok((html.match(/All done/g) || []).length === 1, 'assistant final text is shown exactly once');
ok(!html.includes('need not text-match'), 'the linked workflow transcript copy is suppressed by provider identity');
// Bookmarks (wiki features/bookmarks): the answer drawn from its step is its transcript message.
ok(entries.find((e) => e.activity?.id === 'reply')?.messageId === 'a1', 'an answer drawn from its step stands for its transcript message');
ok(!entries.find((e) => e.activity?.id === 'cmd')?.messageId, 'a step that is no message is not bookmarkable');
global.ICON.bookmark = '<svg data-icon="bookmark"></svg>';
global.conceptText = () => 'pins it for everyone on this task';
const markView = { taskId: 'task-1', mayBookmark: true, bookmarks: [{ messageId: 'a1', role: 'do', at: 2, createdByLabel: 'Ann' }] };
const marked = entries.map((entry) => renderConversationEntry(entry, markView)).join('');
ok(/class="msg agent bookmarked" data-message-id="a1"/.test(marked), 'the bookmarked answer carries its mark and its message id');
ok(marked.includes('data-bookmark="a1"') && marked.includes('aria-pressed="true"') && marked.includes('Bookmarked by Ann'), 'its toggle is on, saying who pinned it');
ok(marked.includes('data-bookmark="u1"') && marked.includes('aria-pressed="false"'), 'any other message offers the toggle');
const readOnly = entries.map((entry) => renderConversationEntry(entry, { ...markView, mayBookmark: undefined })).join('');
ok(!readOnly.includes('data-bookmark=') && readOnly.includes('class="msg-bookmark on" role="img"'), 'a reader who may not change them sees the mark, no toggle');
const inherited = renderConversationEntry({ ...entries.find((e) => e.activity?.id === 'reply'), inherited: true }, { inheritedBookmarks: { ids: ['a1'], num: 7 } });
ok(inherited.includes('Bookmarked in #7') && !inherited.includes('data-bookmark=') && !inherited.includes('data-message-id'), 'a fork shows its source’s bookmark read-only');
ok(!renderConversationEntry({ type: 'message', message: { id: 'p1', role: 'user', text: 'Later', ts: 3 }, pending: true }, markView).includes('msg-bookmark'),
  'a message not sent yet cannot be bookmarked');
ok(html.includes('Explain this with gemini-3.6-flash'), 'agent messages offer the effective explanation model');
S.meta.explanationsEnabled = false;
const unexplained = explainMessageAffordance({ sourceKey: 'activity:4', conversationRole: 'do', activity: { title: 'Area: $x^2$' } }, S.view);
ok(!unexplained.includes('explain-run') && !unexplained.includes('explain-more') && unexplained.includes('tex-toggle'),
  'with explanations off, messages keep the TeX toggle but offer no Explain button');
S.meta.explanationsEnabled = true;
const eventOrder = S.taskEvents;
S.taskEvents = [...eventOrder].reverse();
const shuffled = conversationEntries(transcript);
ok(shuffled.filter((entry) => entry.activity?.id === 'cmd').length === 1
  && shuffled.find((entry) => entry.activity?.id === 'cmd')?.activity.phase === 'completed',
  'provider updates fold by durable sequence even when fetch and websocket events arrive out of array order');
S.taskEvents = eventOrder;
const legacyEntries = conversationEntries({ role: 'do', messages: [
  { id: 'legacy-a1', role: 'agent', text: 'All done', ts: 2 },
] });
ok(legacyEntries.filter((entry) => entry.activity?.title === 'All done' || entry.message?.text === 'All done').length === 1,
  'historical transcript copies still de-duplicate by exact text');
const agedOutEntries = conversationEntries({ role: 'do', messages: [
  { id: 'new-a1', role: 'agent', text: 'Archived final', ts: 2,
    sourceActivity: { turnId: 'turn-outside-event-window', id: 'reply', attempt: 1 } },
] });
ok(agedOutEntries.some((entry) => entry.message?.text === 'Archived final'),
  'a linked transcript remains visible after its provider event ages out of the bounded window');
S.taskEvents.push({ seq: 8, ts: 1710000007000, type: 'agent.activity', payload: {
  role: 'do', turnId: 'turn-1', attempt: 1, id: 'reply-again', kind: 'message', phase: 'completed', title: 'All done',
} });
const repeatedProviderEntries = conversationEntries(transcript);
ok(repeatedProviderEntries.filter((entry) => entry.activity?.title === 'All done').length === 1,
  'duplicate provider message items in one turn collapse to the last copy');
S.taskEvents.pop();
const replacedProviderIdEntries = conversationEntries({ role: 'do', messages: [
  { id: 'replaced-id', role: 'agent', text: 'All done', ts: 2,
    sourceActivity: { turnId: 'turn-1', id: 'provider-replaced-this-id', attempt: 1 } },
] });
ok(replacedProviderIdEntries.filter((entry) => entry.activity?.title === 'All done' || entry.message?.id === 'replaced-id').length === 1,
  'a replaced provider item id still de-duplicates the final reply within its turn');
const sameTextOtherTurnEntries = conversationEntries({ role: 'do', messages: [
  { id: 'other-turn', role: 'agent', text: 'All done', ts: 2,
    sourceActivity: { turnId: 'turn-2', id: 'reply', attempt: 1 } },
] });
ok(sameTextOtherTurnEntries.filter((entry) => entry.activity?.title === 'All done' || entry.message?.id === 'other-turn').length === 2,
  'the turn-scoped fallback preserves a genuinely repeated reply from another turn');
const legacyLineEndingEntries = conversationEntries({ role: 'do', messages: [
  { id: 'legacy-crlf', role: 'agent', text: 'All done\r\n', ts: 2 },
] });
ok(legacyLineEndingEntries.filter((entry) => entry.activity?.title === 'All done' || entry.message?.id === 'legacy-crlf').length === 1,
  'historical provider/transcript copies de-duplicate across line-ending normalization');
// The provider item a transcript reply stands for is the turn's final answer;
// narration between tool calls is not (the outline keeps only answers in view).
S.taskEvents.push({ seq: 3.5, ts: 1710000003500, type: 'agent.activity', payload: {
  role: 'do', turnId: 'turn-1', attempt: 1, id: 'narration', kind: 'message', phase: 'completed', title: 'Running the tests now',
} });
const answerOf = (list) => list.filter((entry) => entry.answer).map((entry) => entry.activity.title).join('|');
ok(answerOf(conversationEntries(transcript)) === 'All done', 'the provider item a reply links to is the answer; narration is not');
ok(answerOf(conversationEntries({ role: 'do', messages: [
  { id: 'replaced-id', role: 'agent', text: 'All done', ts: 2, sourceActivity: { turnId: 'turn-1', id: 'provider-replaced-this-id', attempt: 1 } },
] })) === 'All done', 'a replaced provider item id still marks the answer');
ok(answerOf(conversationEntries({ role: 'do', messages: [{ id: 'legacy-a1', role: 'agent', text: 'All done', ts: 2 }] })) === 'All done',
  'a historical transcript copy marks its answer by text');
ok(answerOf(conversationEntries({ role: 'do', messages: [] })) === '', 'without a transcript reply nothing is an answer yet');
// #1099: the report written before open_pr and the line after it are one reply;
// both stay in view, not just the line that points to the report.
S.taskEvents.push({ seq: 4.5, ts: 1710000004500, type: 'agent.activity', payload: {
  role: 'do', turnId: 'turn-1', attempt: 1, id: 'after-open-pr', kind: 'message', phase: 'completed', title: 'Sent back to Review.',
} });
const joined = conversationEntries({ role: 'do', messages: [{ id: 'a-joined', role: 'agent', text: 'All done\n\nSent back to Review.', ts: 2,
  sourceActivity: { turnId: 'turn-1', id: 'after-open-pr', attempt: 1, parts: ['reply', 'after-open-pr'] } }] });
ok(answerOf(joined) === 'All done|Sent back to Review.', 'every part of a joined reply is an answer; narration is not');
ok(!joined.some((entry) => entry.message?.id === 'a-joined'), 'a joined reply is shown once, as its parts');
// #1105: a page that has read only the end of it shows the whole reply instead, once.
const partly = conversationEntries({ role: 'do', messages: [{ id: 'a-joined', role: 'agent', text: 'All done\n\nSent back to Review.', ts: 2,
  sourceActivity: { turnId: 'turn-1', id: 'after-open-pr', attempt: 1, parts: ['reply', 'after-open-pr'] } }] },
S.taskEvents.filter((event) => event.payload.id !== 'reply'));
ok(partly.some((entry) => entry.message?.id === 'a-joined') && !partly.some((entry) => entry.activity?.id === 'after-open-pr'),
  'a joined reply read in part is shown whole, once');
S.taskEvents = S.taskEvents.filter((event) => event.seq !== 4.5);
S.taskEvents = S.taskEvents.filter((event) => event.seq !== 3.5);
S.explanationErrors['activity:4'] = { code: 'explanation_api_key_missing', provider: 'openrouter' };
const missingKey = renderConversationEntry(entries.find((entry) => entry.sourceKey === 'activity:4'));
ok(missingKey.includes('API key for openrouter not found') && missingKey.includes('#settings-agents') && missingKey.includes('#project-explanation'), 'missing-key guidance links to agent logins and the project explanation default');
delete S.explanationErrors['activity:4'];

// Explanations are durable annotations attached immediately beneath their source,
// not workflow messages that get replayed to the coding agent.
S.taskEvents.push({ seq: 7, ts: 1710000006000, type: 'conversation.explanation', payload: {
  role: 'do', sourceKey: 'activity:4', text: 'The work is complete.', provider: 'openrouter', model: 'google/gemini-3.6-flash',
} });
const explained = conversationEntries(transcript);
const sourceIndex = explained.findIndex((entry) => entry.sourceKey === 'activity:4');
ok(explained[sourceIndex + 1]?.type === 'explanation', 'a durable explanation renders directly after its source message');
ok(renderConversationEntry(explained[sourceIndex + 1]).includes('Explanation'), 'the annotation is visibly labelled Explanation');

// Explanations are loaded independently from the bounded activity window. The
// API includes the old source event so its annotation does not fall to the end
// of a long conversation after that provider item ages out.
const fullEvents = S.taskEvents;
const sourceEvent = fullEvents.find((event) => event.seq === 4);
S.taskEvents = [{ seq: 9, ts: 1710000009000, type: 'conversation.explanation', payload: {
  role: 'do', sourceKey: 'activity:4', text: 'Recovered explanation', sourceEvent,
} }];
const bounded = conversationEntries(transcript);
const recoveredSource = bounded.findIndex((entry) => entry.activity?.id === 'reply');
ok(recoveredSource >= 0 && bounded[recoveredSource + 1]?.explanation?.text === 'Recovered explanation',
  'an explanation stays beneath a source activity recovered from outside the bounded event window');

// A provider can publish another update for the same message after Explain was
// clicked. Match by provider identity as well as the old event sequence.
S.taskEvents.unshift({ seq: 8, ts: 1710000008000, type: 'agent.activity', payload: {
  role: 'do', turnId: 'turn-1', attempt: 1, id: 'reply', kind: 'message', phase: 'completed', title: 'All done (final)',
} });
const updated = conversationEntries(transcript);
const updatedSource = updated.findIndex((entry) => entry.activity?.id === 'reply');
ok(updatedSource >= 0 && updated[updatedSource + 1]?.type === 'explanation',
  'an explanation remains attached when its provider message receives a later update');
S.taskEvents = fullEvents;

// A follow-up accepted while the agent is still running is journaled before the
// workflow republishes its transcript, so it must appear from the event alone.
const followUp = { id: 'u-live', role: 'user', text: 'One more requirement', ts: 1710000005000 };
S.taskEvents.push({ seq: 5, ts: followUp.ts, type: 'conversation.message', payload: { role: 'do', message: followUp } });
let liveEntries = conversationEntries(transcript);
ok(liveEntries.some((entry) => entry.message?.id === 'u-live'), 'mid-turn user messages render from the durable event');

// Optimistic rendering and the WebSocket can both carry the event, then the
// workflow snapshot eventually catches up. All three copies still render once.
S.taskEvents.push({ seq: 6, ts: followUp.ts, type: 'conversation.message', payload: { role: 'do', message: followUp } });
transcript.messages.push(followUp);
liveEntries = conversationEntries(transcript);
ok(liveEntries.filter((entry) => entry.message?.id === 'u-live').length === 1, 'event and stored transcript copies are de-duplicated');

const linked = renderConversationText('See [app.js](/work/task-1/web/app.js:42) and [docs](https://example.com).', 'agent', S.view);
ok(linked.includes('href="/acme/app/tasks/task-1/file?path=%2Fwork%2Ftask-1%2Fweb%2Fapp.js&amp;line=42"'), 'an agent file link gets a durable task-scoped handoff URL');
ok(!linked.includes('/file?path=https'), 'external links are never treated as world files');
ok(worldFileTarget('/work/task-1/web/app.js#L9', S.view.worldPath).line === 9, 'GitHub-style line fragments are parsed');
ok(worldFileTarget('/other/task/app.js:3', S.view.worldPath) === null, 'absolute paths outside the task world are not intercepted');
ok(worldFileTarget('/workspace/web/app.js:3', undefined, true).path === '/workspace/web/app.js', 'cloud-world file links are intercepted without leaking the remote root');
const cloudLinked = renderConversationText('[app.js](/workspace/web/app.js:3)', 'agent', { taskId: 'task-cloud', worldAvailable: true });
ok(cloudLinked.includes('/acme/app/tasks/task-cloud/file?path=%2Fworkspace%2Fweb%2Fapp.js&amp;line=3'), 'cloud-world file links keep working when this browser is not on the gateway host');
const completedLinked = renderConversationText(
  'Main entry point: [site/index.html](/home/user/karmax/grier/site/index.html)',
  'agent',
  { taskId: 'task-finished', status: 'done' },
);
ok(completedLinked.includes('/acme/app/tasks/task-finished/file?path=%2Fhome%2Fuser%2Fkarmax%2Fgrier%2Fsite%2Findex.html'),
  'a completed task keeps file citations routable after its world availability hint is released');
const markdownLinked = annotateWorldFileLinks('<p><a href="/work/task-1/web/app.js:42" target="_blank">app.js</a></p>', S.view);
ok(markdownLinked.includes('/acme/app/tasks/task-1/file?path=%2Fwork%2Ftask-1%2Fweb%2Fapp.js&amp;line=42'), 'the default Markdown path emits the same durable handoff URL');
ok(renderConversationText('[app](/work/task-1/app.js)', 'user', S.view).includes('[app]('), 'user-authored Markdown remains literal');

// Task 367: a citation of a file in the task's wiki checkout opened a file
// handoff, which cannot contain the wiki. It links to the entry in the wiki
// view, on the task’s own branch until it lands (`from`), whatever form the agent cited it in.
global.projectRoute = (pid, tab) => `/acme/app/${tab}`;
const wikiView = { taskId: 'task-cloud', num: 367, worldWiki: 'app-wiki' };
const wikiLinked = renderConversationText('[review](app-wiki/reviews/2026-09-26/SKILL.md)', 'agent', wikiView);
ok(wikiLinked.includes('href="/acme/app/wiki?from=367#reviews%2F2026-09-26"') && wikiLinked.includes('Open in Memory'),
  'a relative wiki citation links to its entry on the task branch');
ok(renderConversationText('[m](/home/user/app/app-wiki/notes/MEMORY.md)', 'agent', wikiView).includes('href="/acme/app/wiki?from=367#notes"'),
  'an absolute wiki citation links to its entry');
ok(annotateWorldFileLinks('<a href="../app-wiki/SPEC/diagram.png">d</a>', wikiView).includes('href="/acme/app/wiki?from=367#SPEC"'),
  'an attachment links to the entry holding it');
ok(renderConversationText('[x](src/app-wiki/x.ts)', 'agent', wikiView).includes('/tasks/task-cloud/file?'),
  'a same-named folder elsewhere in a repository is still an ordinary file');

// Regression (Task 311): the workflow stamps agent/system replies with a per-array
// sequence number while user messages carry real epoch-ms timestamps. A reply must
// stay right after the message it answers, not be flung to the top of the timeline
// by its tiny `ts`. Use a role with no activity events so ordering is what's tested.
const ordered = conversationEntries({
  role: 'merge',
  messages: [
    { id: 'm0', role: 'user', text: 'first request', ts: 1785089970324 },
    { id: 'a1', role: 'agent', text: 'reply one', ts: 1 },
    { id: 'u1', role: 'user', text: 'a follow-up', ts: 1785111313150 },
    { id: 'a2', role: 'agent', text: 'reply two', ts: 3 },
  ],
}).map((entry) => entry.message.id);
ok(ordered.join(',') === 'm0,a1,u1,a2', 'sequence-numbered replies sort after the message they answer, not at the top');

// Forking addresses the conversation being viewed, including completed agents
// and sessions without a native CLI/config home.
eval(extractFn('avatarDecisionHtml'));
global.approvalPillSlot = () => '';
for (const fn of ['reviewActionBtn', 'isReviewTile', 'reviewTileKind', 'reviewTile', 'reviewInfoCaption', 'reviewInfoActionsHtml', 'reviewInfoFrameHtml']) eval(extractFn(fn));
eval(extractFn('conversationReviewInfo'));
eval(extractFn('conversationError'));
globalThis.autoTipSlotHtml = () => ''; // automation-tips.browser.test.ts covers the tip itself
eval(extractFn('presenceDetail'));
eval(extractFn('waitTitle'));
eval(extractFn('conversationWaitNotice'));
eval(extractFn('contentKey'));
eval(extractFn('conversationFullscreenButton'));
for (const fn of ['transcriptMessagesOf', 'heldRuns', 'conversationGaps', 'loadRunTurns', 'uncoveredSpans', 'readingTranscript', 'hasMessageForm', 'agentEntryText', 'personMessageText', 'messageFormsIn', 'answersForm', 'messageFormStates', 'formAnswerRef', 'conversationEntryKey', 'conversationFoldHtml', 'loadForkHistory', 'loadEarlierTurns', 'inheritedConversationHtml', 'conversationSearchKey', 'conversationSearchOpen', 'conversationSearchBar', 'pendingMessagesHtml', 'followupPlaceholder', 'composerRecipient', 'followupHint', 'conversationAgents', 'earlierMessagesHtml', 'loadingEarlierMessages', 'followUpFor', 'followupComposerHtml', 'conversationPane']) eval(extractFn(fn));
global.narrowViewport = () => false;
global.fmtKeys = (keys) => keys;
global.micButtonHtml = () => '';
global.messageDraft = () => ({ text: '', images: [], files: [] });
eval(extractFn('composerHtml'));
global.SEND_KEYS = 'meta+Enter';
eval(extractFn('taskPlacesLinks'));
eval(extractFn('conversationBar'));
for (const fn of ['humanWaitDetail', 'conversationOutline', 'foldDuration', 'foldSpan', 'foldPreview', 'conversationFoldHead']) eval(extractFn(fn));
for (const fn of ['liveOutputFor', 'liveOutputsFor', 'liveTextOf', 'turnStartSeq', 'liveBubblesHtml']) eval(extractFn(fn));
eval(extractFn('forkBranchDefaults'));
eval(extractFn('taskRecord'));
eval(`async ${extractFn('loadTaskRecord')}`);
eval(extractFn('withEndedGrants'));
eval(`async ${extractFn('forkTaskAgent')}`);
global.AGENT_PROVIDERS = ['claude', 'codex', 'opencode'];
global.availableForkAgent = (agent) => ({ spec: { provider: agent.provider, ...(agent.model ? { model: agent.model } : {}), ...(agent.effort ? { effort: agent.effort } : {}) }, note: '' });
eval(extractFn('wireCheckinSidebar'));
eval(extractFn('wireStopAgents'));
global.conversationApprovalRequests = () => '<div>Pending approvals</div>';
global.conversationPullRequestAsks = () => '';
global.statusPeekHtml = () => '';
global.taskActions = () => '';
global.ICON.arrowDown = '<svg></svg>';
global.liveRoleFor = () => 'do';
global.taskTranscripts = () => [{ role: 'do' }];
global.localWorldPath = () => false;
global.conversationPresence = () => ({ tone: 'muted', label: 'Finished' });
const openedForkForms = [];
global.openTaskForm = (...args) => { openedForkForms.push(args); };
const forkView = { taskId: 'source-task', status: 'done', branch: 'tavya/source-task', targetBranch: 'release', actions: [] };
// The source is archived (not in the task list): its record comes from its attempt group.
global.api = async (url) => url === '/api/tasks/source-task/attempts'
  ? { attempts: [{ id: 'source-task', projectId: 'p1', params: {}, lastView: { ...forkView } }] } : null;
S.sessions = { do: { provider: 'claude' } };
const forkClicks = [];
for (const status of ['done', 'cancelled', 'waiting']) {
  forkView.status = status;
  for (const role of ['do', 'merge', 'confirm', 'resolve']) {
    const html = conversationPane(forkView, { role, messages: [] });
    ok(html.includes('Pending approvals'), `${role} conversation includes pending task approvals`);
    const bar = conversationBar(forkView, { role, messages: [] });
    ok(bar.includes('id="fork-task-agent"') && bar.includes(`data-role="${role}"`), `${role} conversation offers a task fork without a CLI session`);
    let click;
    global.$ = (selector) => selector === '#main'
      ? { querySelector: () => null, querySelectorAll: () => [] }
      : selector === '#fork-task-agent'
        ? { addEventListener: (_type, handler) => { click = handler; } }
        : null;
    wireCheckinSidebar(forkView);
    forkClicks.push(click({ currentTarget: { dataset: { role } } }));
  }
}
// The click first resolves the source's record, so each form opens a moment later.
const forkFormsChecked = Promise.all(forkClicks).then(() => {
  ok(openedForkForms.length === 12, 'every fork click opens the task form');
  for (const [workflow, draft, prompt, params, opts] of openedForkForms) {
    const { role } = params['agent:do'].resumeFrom;
    const status = opts?.fork?.task?.lastView?.status;
    ok(workflow === 'software-dev' && !draft && !prompt
      && params['agent:do'].resumeFrom.taskId === 'source-task'
      && params.base === (status === 'done' ? 'release' : 'tavya/source-task'),
      `${status} ${role} fork opens a new task form with the correct source, branch and an empty next instruction`);
    ok(opts.fork.task.id === 'source-task' && opts.fork.resumeFrom === params['agent:do'].resumeFrom
      && opts.fork.session === S.sessions[role],
      `${status} ${role} fork picks its archived source the way the form's picker does`);
    // It opens on the agent it forks, not the default (#1339).
    ok(params['agent:do'].provider === S.sessions[role]?.provider,
      `${status} ${role} fork opens on its source's harness`);
  }
});
// A source that ran with grants is read with what it ended with, approvals made while it ran included (auto-rubric#3).
const endedGrantsChecked = forkFormsChecked.then(async () => {
  const ended = { authorization: { level: 'maintainer', scope: 'projects', projectIds: ['p1'] }, credentialGrants: ['use-credential:item:cred_fly'] };
  const fallback = global.api;
  global.api = async (url) => url === '/api/tasks/granted-task/attempts'
    ? { attempts: [{ id: 'granted-task', projectId: 'p1', params: { _authorization: { level: 'maintainer' } }, lastView: { status: 'done' } }] }
    : url === '/api/tasks/granted-task/authorization' ? ended : null;
  openedForkForms.length = 0;
  await forkTaskAgent('granted-task', 'do', { taskId: 'granted-task', status: 'done' });
  ok(openedForkForms[0]?.[4]?.fork?.task?._endedGrants === ended, 'the Fork button opens the form with the grants its source ended with');
  global.api = fallback;
});
ok(!conversationPane(forkView, null).includes('fork-task-agent'), 'missing conversations have no fork action');
const keyTranscript = { role: 'do', messages: [] };
S.taskEvents = [{ seq: 900, ts: 1710000001000, type: 'agent.activity', payload: {
  role: 'do', turnId: 'stable-turn', attempt: 1, id: 'command', kind: 'command', phase: 'started', title: 'npm test',
} }];
const runningKey = conversationPane(forkView, keyTranscript).match(/data-conversation-key="([^"]+)"/)[1];
S.taskEvents.push({ seq: 901, ts: 1710000002000, type: 'agent.activity', payload: {
  ...S.taskEvents[0].payload, phase: 'completed', detail: 'Passed',
} });
const completedKey = conversationPane(forkView, keyTranscript).match(/data-conversation-key="([^"]+)"/)[1];
ok(runningKey === completedKey, 'tool updates keep a stable DOM key across event sequence numbers');
S.taskEvents = [];


// Review info is task-wide, compact, and follows the conversation in every role.
for (const info of [undefined, {}, { completion: 'finished' }]) {
  ok(conversationReviewInfo({ reviewInfo: info }) === '', 'empty review info reserves no space');
}
const reviewView = { ...forkView, reviewInfo: {
  caption: 'Check <layout>',
  actions: [{ kind: 'open', label: 'Report', target: 'report.md' }, { kind: 'run', label: 'Preview', command: 'npm start' }],
  links: [{ label: 'Unsafe link', url: 'javascript:alert(1)' }],
  html: '<iframe>large preview</iframe>',
} };
global.resourceReviewPlaceholder = () => '<div id="review-resources"></div>';
// #1592: outside Review there is no "Summary" card: review info is in the Status
// tab's Review section, and what the task needs from people is on its card.
ok(!conversationPane(reviewView, { role: 'do', messages: [{ id: 'final', role: 'agent', text: 'Final response', ts: 1 }] }).includes('review-info'),
  'no Summary card outside Review');
for (const role of ['do', 'merge', 'confirm', 'resolve']) {
  const html = conversationPane({ ...reviewView, stage: 'review' }, { role, messages: [{ id: 'final', role: 'agent', text: 'Final response', ts: 1 }] });
  ok(html.indexOf('>Review<') > html.indexOf('Final response'), `${role} review info follows the conversation`);
  ok(html.includes('Check &lt;layout&gt;'), 'review caption is escaped');
  ok(html.includes('data-idx="1" data-kind="run"'), 'review actions preserve API indices');
  ok(html.includes('class="raw hidden review-action-out" id="review-action-out"'), 'command output takes no space until run');
  ok(html.includes('href="#"'), 'unsafe legacy link is neutralized');
  ok(html.includes('class="review-info-frame" id="review-info-frame"') && html.includes('sandbox="allow-scripts"') && !html.includes('<iframe>large preview'), 'the preview shows in place, sandboxed, from its own URL');
  ok((html.match(/id="review-actions"/g) || []).length === 1, 'review actions have a single wiring target');
}
// The review closes the conversation, so it carries what the Overview tab used to.
const atReview = conversationReviewInfo({ taskId: 't', stage: 'review', reviewInfo: { completion: 'stalled' } });
ok(atReview.includes('>Review<') && atReview.includes('id="review-resources"') && atReview.includes('id="review-resource-inventory"'), 'in Review the resources to save close the conversation');
ok(atReview.includes('without signalling completion'), 'an agent that stopped without signalling completion is flagged');
// A spend's old buttons in review info (written before #1592) are never drawn:
// its Status card's Needs-you item is the one place it is decided.
const spend = conversationReviewInfo({ taskId: 't', stage: 'review', reviewInfo: { summary: 'Approval needed to spend $10.00', actions: [
  { kind: 'open', label: 'Report', target: 'r.md' },
  { kind: 'payment', label: 'Approve spend', requestId: 'sr', operation: 'approve' },
  { kind: 'payment', label: 'Deny spend', requestId: 'sr', operation: 'deny' },
  { kind: 'run', label: 'Serve', command: 'npm start' }] } });
ok(!spend.includes('data-kind="payment"') && !spend.includes('Approve spend'), 'no spend buttons in review info');
ok(spend.includes('data-idx="0"') && spend.includes('data-idx="3" data-kind="run"'), 'other review actions keep their indices');
ok(conversationError({ error: 'boom <x>' }).includes('boom &lt;x&gt;') && conversationError({}) === '', 'a recorded failure shows once, escaped, in the conversation');


// #1592/#1623: the wait is the agent's own message; nothing in the conversation
// draws it a second time, as "Input requested" or otherwise.
eval(extractFn('humanWaitDetail'));
S.taskEvents = [];
const requestView = { taskId: 'task-1', status: 'waiting', updatedAt: 1710000010000,
  waitingFor: { kind: 'human', detail: 'Choose a deployment target.' },
  actions: [{ name: 'followUp', enabled: true, roles: ['do'] }] };
const requestKey = `input-request:${requestView.updatedAt}`;
const askTranscript = { role: 'do', messages: [
  { id: 'ask', role: 'agent', text: 'Choose a deployment target.', ts: 1710000009000 },
  { id: 'next', role: 'user', text: 'Production, please', ts: 1710000040000 },
] };
let requestHtml = conversationPane(requestView, { role: 'do', messages: [] });
ok(!requestHtml.includes('input-request') && !requestHtml.includes('Input requested'), 'no Input requested card for the current wait');
// An explanation of a wait saved before 2026-12-20 (sourceRequest) stands under
// the message it explains, and the wait's text is never repeated.
const waitExplanation = { seq: 30, ts: 1710000011000, type: 'conversation.explanation', payload: {
  role: 'do', sourceKey: requestKey, sourceRequest: { text: requestView.waitingFor.detail, ts: requestView.updatedAt },
  text: 'Pick where the update should go.', model: 'google/gemini-3.6-flash',
} };
S.taskEvents = [waitExplanation];
requestHtml = conversationPane(requestView, askTranscript);
ok(!requestHtml.includes('input-request') && !requestHtml.includes('Input requested'), 'an explained wait draws no card');
ok(requestHtml.split('Choose a deployment target.').length === 2, 'the wait text appears once: the agent message');
ok(requestHtml.indexOf('Choose a deployment target.') < requestHtml.indexOf('Pick where the update should go.')
  && requestHtml.indexOf('Pick where the update should go.') < requestHtml.indexOf('Production, please'), 'the explanation stands under the message it explains');
ok(conversationEntries(askTranscript).map((entry) => entry.type).join(',') === 'message,explanation,message', 'explanation is attached to its message');
const resolvedHtml = conversationPane({ ...requestView, status: 'active', waitingFor: undefined }, askTranscript);
ok(resolvedHtml.includes('Pick where the update should go.') && !resolvedHtml.includes('input-request'), 'resolved: still under its message');
// With no such message in the page, it is not shown at all (never an orphan card).
const lonely = conversationPane(requestView, { role: 'do', messages: [{ id: 'before', role: 'user', text: 'Earlier question', ts: 1710000000000 }] });
ok(!lonely.includes('Pick where the update should go.') && !lonely.includes('Choose a deployment target.'), 'an explanation of a wait without its message is not shown');
ok(!conversationPane(requestView, { role: 'merge', messages: [] }).includes('Pick where the update should go.'), 'it stays in its own conversation');
// A message repeated in two turns: the explanation goes under the one it explained (not later).
S.taskEvents = [waitExplanation];
const repeated = conversationEntries({ role: 'do', messages: [askTranscript.messages[0], askTranscript.messages[1],
  { id: 'ask2', role: 'agent', text: 'Choose a deployment target.', ts: 1710000050000 }] });
ok(repeated.map((entry) => entry.type + (entry.message ? ':' + entry.message.id : '')).join(',') === 'message:ask,explanation,message:next,message:ask2',
  'an explanation attaches to the message it explained, not a later repeat');
S.taskEvents = [];

// Master-wide (#1623): no conversation entry is labelled Input requested,
// Needs attention or CI failed, whatever the task waits on, and the console
// builds no entry of the removed kind.
{
  const renderer = extractFn('renderConversationEntry') + extractFn('conversationEntries');
  for (const label of ['Input requested', 'Needs attention', 'CI failed', "'input-request'"])
    ok(!renderer.includes(label), `the conversation never draws ${label}`);
  for (const reason of [undefined, 'input', 'error', 'ci', 'merge', 'authorization']) {
    S.taskEvents = [waitExplanation];
    const html = conversationPane({ ...requestView, waitingFor: { ...requestView.waitingFor, ...(reason ? { reason } : {}) } }, askTranscript);
    ok(!/Input requested|Needs attention|CI failed|input-request/.test(html), `no wait card when waiting for ${reason || 'a person'}`);
  }
  S.taskEvents = [];
}

// The control is present beside Explain and reflects the global preference.
global.markdownEnabled = () => true;
const mathEntry = { sourceKey: 'message:math', conversationRole: 'merge', message: { text: 'Area: $x^2$' } };
ok(explainMessageAffordance(mathEntry, S.view).includes('aria-pressed="true"'), 'math toggle reflects enabled preference');
mathPreference = false;
ok(explainMessageAffordance(mathEntry, S.view).includes('aria-pressed="false"'), 'math toggle reflects disabled preference');
ok(explainMessageAffordance({ ...mathEntry, conversationRole: 'do' }, S.view).includes('aria-pressed="false"'), 'every agent conversation shares the preference');
mathPreference = true;
global.markdownEnabled = () => false;
ok(explainMessageAffordance(mathEntry, S.view).includes('disabled><span class="tex-mark"'), 'math toggle explains Markdown prerequisite and is disabled without it');

// Task 219 stored updatedAt=17 as a wait's time: an explanation of such a wait
// still finds its message by text, not by that time.
{
  const revisionTranscript = { role: 'do', messages: [
    { id: 'before', role: 'user', text: 'Earlier question', ts: 1710000000000 },
    { id: 'ask', role: 'agent', text: 'Choose a deployment target.', ts: 1710000009000 },
    { id: 'later', role: 'user', text: 'Later follow-up', ts: 1710000020000 },
  ] };
  const annotation = { seq: 40, ts: 1710000011000, type: 'conversation.explanation', payload: {
    role: 'do', sourceKey: 'input-request:17', sourceRequest: { text: requestView.waitingFor.detail, ts: 17 }, text: 'First explanation',
  } };
  S.taskEvents = [{ ...annotation, seq: 50, ts: 1710000030000, payload: { ...annotation.payload, text: 'Second explanation' } }, annotation];
  const entries = conversationEntries(revisionTranscript);
  ok(entries.map((entry) => entry.type).join(',') === 'message,message,explanation,explanation,message',
    'revision-stamped wait explanations stay under their message, in order, before later follow-ups');
  ok(entries[2].explanation.text === 'First explanation' && entries[3].explanation.text === 'Second explanation', 'repeated explanations keep their order');
  S.taskEvents = [];
}

// A message that waited is never lost (wiki features/queued-messages): it shows
// with its clock and copy button; Unsend only where there is a box to take it into.
{
  global.ICON.clock = '<svg data-icon="clock"></svg>';
  const stubbedCopy = global.messageCopyButton;
  global.messageCopyButton = (text) => `<button class="msg-copy" data-copy-msg="${text}"></button>`;
  const kept = { message: { id: 'u9', role: 'user', text: 'Write it as CSV', ts: 1710000040000 }, role: 'do', mine: true };
  const live = pendingMessagesHtml({ ...requestView, updatedAt: 17, status: 'active', pendingMessages: [kept] }, { role: 'do' }, [], true);
  ok(live.includes('data-pending="u9"') && live.includes('Write it as CSV') && live.includes('Not sent yet.') && live.includes('unsend-pending'),
    'a kept message shows as not sent, with Unsend for its sender');
  const ended = pendingMessagesHtml({ ...requestView, updatedAt: 17, status: 'cancelled', pendingMessages: [kept] }, { role: 'do' }, [], false);
  ok(ended.includes('Write it as CSV') && ended.includes('the task ended') && !ended.includes('unsend-pending') && ended.includes('data-copy-msg="Write it as CSV"'),
    'when its task ended first it stays on screen, copyable, without Unsend into a box that is gone');
  ok(!pendingMessagesHtml({ ...requestView, updatedAt: 17, pendingMessages: [kept] }, { role: 'do' }, [{ type: 'message', message: kept.message }], true),
    'once delivered it shows only as said');
  global.messageCopyButton = stubbedCopy;
}

// Runs and gaps (wiki features/bookmarks): a page holds runs of messages, read
// around one far back, with the messages between them unread until asked for.
for (const fn of ['mergeRuns', 'runsWindow']) eval(extractFn(fn));
{
  const m = (i) => ({ id: `m${i}`, role: i % 2 ? 'agent' : 'user', text: `Message ${i}`, ts: 1_710_000_000_000 + i * 60_000 });
  const range = (from, to) => Array.from({ length: to - from }, (_, k) => m(from + k));
  const tail = { from: 900, messages: range(900, 1000) };
  const around = { from: 100, messages: range(100, 301) };
  const runs = mergeRuns([tail], around);
  ok(JSON.stringify(runs.map((r) => [r.from, r.messages.length])) === '[[100,201],[900,100]]', 'a window read far back is a run of its own');
  // Touching or overlapping runs become one; what was just read wins.
  const fresh = { ...m(300), text: 'edited' };
  const joined = mergeRuns(runs, { from: 300, messages: [fresh, ...range(301, 900)] });
  ok(joined.length === 1 && joined[0].from === 100 && joined[0].messages.length === 900, 'filling a gap whole joins the runs');
  ok(joined[0].messages[200].text === 'edited', 'what was just read replaces what was held');
  const win = runsWindow(runs, 1000);
  ok(JSON.stringify(win.at) === '{"from":100,"total":1000,"runs":[{"from":100,"to":301},{"from":900,"to":1000}]}', 'the window says where each run is');
  ok(JSON.stringify(runsWindow([tail], 1000).at) === '{"from":900,"total":1000}', 'one run is from and total, as before');

  // The view as a page holds it; its gap, and what conversationEntries draws for it.
  const view = { taskId: 'long', messages: win.messages, conversationWindow: { roles: { do: win.at } } };
  ok(JSON.stringify(heldRuns(view, 'do').map((r) => [r.from, r.messages[0].id])) === '[[100,"m100"],[900,"m900"]]', 'the runs read back from the view');
  const gaps = conversationGaps(view, 'do');
  ok(gaps.length === 1 && gaps[0].from === 301 && gaps[0].to === 900 && gaps[0].afterTs === m(300).ts && gaps[0].beforeTs === m(900).ts, 'a gap names its messages and the times either side');
  const step = (id, ts) => ({ type: 'agent.activity', seq: ts, ts, payload: { role: 'do', turnId: id, attempt: 1, id: 's', kind: 'command', title: `work ${id}`, phase: 'completed' } });
  const gapped = conversationEntries({ role: 'do', from: 100, gaps, messages: win.messages },
    [step('in-run', m(150).ts + 1), step('in-gap', m(500).ts), step('in-tail', m(950).ts + 1)], null);
  ok(gapped.filter((e) => e.type === 'gap').length === 1, 'the gap has one row');
  ok(!gapped.some((e) => e.activity?.title === 'work in-gap'), 'work in a gap waits with its messages');
  ok(gapped.some((e) => e.activity?.title === 'work in-run') && gapped.some((e) => e.activity?.title === 'work in-tail'), 'work in the runs shows');
  const at = gapped.findIndex((e) => e.type === 'gap');
  ok(gapped[at - 1]?.message?.id === 'm300' && gapped[at + 1]?.message?.id === 'm900', 'the gap stands between the runs');
  global.EARLIER_MESSAGES_PAGE = 200;
  global.fillingConversationGap = () => false;
  const gapHtml = renderConversationEntry(gapped[at], { taskId: 'long' });
  ok(/Show 200 later.*599 messages.*Show 200 earlier/.test(gapHtml) && gapHtml.includes('data-gap-at="301"'), 'its row reads a page from either side');
  ok(/Show 5 messages/.test(renderConversationEntry({ ...gapped[at], gap: { ...gaps[0], to: 306 } }, { taskId: 'long' })), 'a small gap reads whole');
  // Never folded into work, nor work folded across it.
  const outline = conversationOutline(gapped, {});
  ok(outline.some((item) => !item.fold && item.entry.type === 'gap'), 'the gap stays in view');
  ok(!outline.some((item) => item.fold && item.entries.some((e) => e.message?.id === 'm300') && item.entries.some((e) => e.message?.id === 'm900')), 'no fold spans a gap');
  ok(JSON.stringify(uncoveredSpans(10, 100, [[0, 20], [50, 60], [90, Infinity]])) === '[[21,50],[61,90]]', 'turns are read only for the time not read yet');
  ok(JSON.stringify(uncoveredSpans(5, 5, [])) === '[[5,5]]', 'a run of one message reads its moment');
}

endedGrantsChecked.then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
