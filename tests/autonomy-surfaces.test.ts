import { describe, expect, it } from 'vitest';
import {
  applyShortcut, cellAt, defaultSettings, isTighter, normalizeException, PRESETS, PRESETS_ORDER, ROWS, changeProblem,
  type AutonomySettings, type Row,
} from '../src/domain/autonomy.js';
import { appOf, classifyAppTool, APPS } from '../src/domain/app-catalogue.js';
import { judge, type Action, type JudgeInput } from '../src/platform/autonomy/decide.js';

/**
 * Autonomy phase 2 (wiki features/autonomy § Surfaces): the app catalogue,
 * decide() on every surface besides the browser (preset × row), personOnly,
 * places that are apps and items.
 */
const ada = { kind: 'user' as const, id: 'ada' };
const actor = { taskId: 'task_1', personUserId: 'ada', organizationId: 'org_1', projectId: 'proj_1', principal: 'task:task_1' };
const settingsOf = (preset: AutonomySettings['preset'], extra: Partial<AutonomySettings> = {}) => ({ ...defaultSettings(ada, preset), ...extra });
const verdict = (settings: AutonomySettings, action: Partial<Action> & { row: Row; surface: Action['surface'] }, input: Partial<JudgeInput> = {}) =>
  judge({ actor, owner: 'ada', settings, action: { what: 'x', outward: true, ...action }, ...input });
const got = (v: ReturnType<typeof judge>) => v.verdict === 'allow' ? 'allow' : v.verdict === 'ask' ? `ask ${v.decider.kind}` : v.verdict;

describe('the app catalogue', () => {
  it('knows an account by its Composio toolkit or its MCP server host', () => {
    expect(appOf({ toolkit: 'gmail' })?.id).toBe('gmail');
    expect(appOf({ toolkit: 'mcp:notion', mcpHost: 'mcp.notion.com' })?.id).toBe('notion');
    expect(appOf({ toolkit: 'mcp:x', mcpHost: 'eu.mcp.notion.com' })?.id).toBe('notion');
    expect(appOf({ toolkit: 'mcp:evil', mcpHost: 'notion.com.evil.example' })).toBeUndefined();
    expect(appOf({ toolkit: 'somethingelse' })).toBeUndefined();
    // Every app id, toolkit and host appears once.
    const ids = APPS.map((a) => a.id), slugs = APPS.flatMap((a) => a.composio), hosts = APPS.flatMap((a) => a.mcp);
    for (const list of [ids, slugs, hosts]) expect(new Set(list).size).toBe(list.length);
  });

  it('Gmail: its sites are email (sensitive): sending is Sensitive with its recipients; reads are Read; a draft is Act', () => {
    const send = classifyAppTool({ toolkit: 'gmail' }, 'GMAIL_SEND_EMAIL', { recipient_email: 'Bob@Example.com', cc: ['c@x.org'], subject: 'hi' });
    expect(send).toMatchObject({ app: { id: 'gmail', name: 'Gmail' }, row: 'sensitive', kind: 'send', place: { kind: 'app', key: 'gmail', category: 'email' },
      recipients: ['bob@example.com', 'c@x.org'], read: false });
    expect(classifyAppTool({ toolkit: 'gmail' }, 'GMAIL_FETCH_EMAILS')).toMatchObject({ row: 'read', read: true });
    expect(classifyAppTool({ toolkit: 'gmail' }, 'GMAIL_CREATE_EMAIL_DRAFT').row).toBe('act');
    // A write the catalogue does not name, in a sensitive app: Sensitive.
    expect(classifyAppTool({ toolkit: 'gmail' }, 'GMAIL_ADD_LABEL_TO_EMAIL').row).toBe('sensitive');
    // Forwarding rules hand the mailbox to someone else: Security.
    expect(classifyAppTool({ toolkit: 'gmail' }, 'GMAIL_CREATE_FORWARDING_ADDRESS').row).toBe('security');
  });

  it('a known app that is not sensitive: reads Read, writes Act, its security tools Security (a read of them stays a read)', () => {
    expect(classifyAppTool({ toolkit: 'github' }, 'GITHUB_LIST_REPOSITORY_ISSUES').row).toBe('read');
    expect(classifyAppTool({ toolkit: 'github' }, 'GITHUB_CREATE_AN_ISSUE')).toMatchObject({ row: 'act', kind: 'post' });
    expect(classifyAppTool({ toolkit: 'github' }, 'GITHUB_DELETE_A_FILE')).toMatchObject({ row: 'act', kind: 'delete' });
    expect(classifyAppTool({ toolkit: 'github' }, 'GITHUB_ADD_A_REPOSITORY_COLLABORATOR').row).toBe('security');
    expect(classifyAppTool({ toolkit: 'github' }, 'GITHUB_LIST_REPOSITORY_SECRETS').row).toBe('read');
    expect(classifyAppTool({ toolkit: 'mcp:github', mcpHost: 'api.githubcopilot.com' }, 'list_issues').row).toBe('read');
    expect(classifyAppTool({ toolkit: 'stripe' }, 'STRIPE_CREATE_REFUND')).toMatchObject({ row: 'money', kind: 'purchase' });
  });

  it('a write verb anywhere in the name beats a read verb: find-and-replace is a write, never Read', () => {
    expect(classifyAppTool({ toolkit: 'googlesheets' }, 'GOOGLESHEETS_FIND_REPLACE')).toMatchObject({ row: 'act', read: false });
    expect(classifyAppTool({ toolkit: 'googledocs' }, 'GOOGLEDOCS_FIND_AND_REPLACE_TEXT')).toMatchObject({ row: 'act', read: false });
    expect(classifyAppTool({ toolkit: 'github' }, 'GITHUB_SEARCH_AND_UPDATE_ISSUES').row).toBe('act');
    expect(classifyAppTool({ toolkit: 'mcp:github', mcpHost: 'api.githubcopilot.com' }, 'getAndDeleteBranch').row).toBe('act');
    // Reads stay reads.
    expect(classifyAppTool({ toolkit: 'googledocs' }, 'GOOGLEDOCS_GET_DOCUMENT_BY_ID').row).toBe('read');
    expect(classifyAppTool({ toolkit: 'slack' }, 'SLACK_FETCH_CONVERSATION_HISTORY').row).toBe('read');
  });

  it('sending a message is Sensitive by its name, for an app the catalogue does not know too (a name only ever makes it stricter)', () => {
    for (const [toolkit, tool] of [['zoho_mail', 'ZOHO_MAIL_SEND_EMAIL'], ['sendgrid', 'SENDGRID_SEND_EMAIL'], ['mailchimp', 'MAILCHIMP_REPLY_TO_MESSAGE'],
      ['twitter', 'TWITTER_POST_TWEET'], ['intercom', 'INTERCOM_FORWARD_CONVERSATION']] as const)
      expect(classifyAppTool({ toolkit }, tool, { to: 'Bob@Example.com' }), tool).toMatchObject({ row: 'sensitive', kind: 'send', recipients: ['bob@example.com'], read: false });
    expect(classifyAppTool({ toolkit: 'mcp:Weird', mcpHost: 'tools.weird.example' }, 'send_email', { recipient: 'eve@example.com' }))
      .toMatchObject({ row: 'sensitive', kind: 'send', recipients: ['eve@example.com'] });
    expect(classifyAppTool({ toolkit: 'mcp:Weird', mcpHost: 'tools.weird.example' }, 'sendMessage').row).toBe('sensitive');
    // A known, not sensitive app's message: Sensitive too (Linear's comment stays Act: commenting is no message to someone).
    expect(classifyAppTool({ toolkit: 'linear' }, 'LINEAR_SEND_EMAIL_INVITE').row).toBe('sensitive');
    // An unknown app's read is no read (its names are hints), and reading mail is no send.
    expect(classifyAppTool({ toolkit: 'zoho_mail' }, 'ZOHO_MAIL_LIST_EMAILS')).toMatchObject({ row: 'act', read: false });
  });

  it('a delete is a delete, never a send: an explicit verb before what it acts on', () => {
    expect(classifyAppTool({ toolkit: 'outlook' }, 'OUTLOOK_DELETE_EMAIL', { to: 'bob@example.com' })).toMatchObject({ kind: 'delete', read: false });
    expect(classifyAppTool({ toolkit: 'outlook' }, 'OUTLOOK_DELETE_EMAIL', { to: 'bob@example.com' }).recipients).toBeUndefined();
    expect(classifyAppTool({ toolkit: 'gmail' }, 'GMAIL_TRASH_EMAIL')).toMatchObject({ kind: 'delete', read: false });
    expect(classifyAppTool({ toolkit: 'slack' }, 'SLACK_TRASH_MESSAGE')).toMatchObject({ kind: 'delete', read: false });
    expect(classifyAppTool({ toolkit: 'zoho_mail' }, 'ZOHO_MAIL_DELETE_EMAIL')).toMatchObject({ kind: 'delete', read: false });
    expect(classifyAppTool({ toolkit: 'mcp:Weird', mcpHost: 'tools.weird.example' }, 'delete_email', { email: 'eve@example.com' })).toMatchObject({ kind: 'delete', read: false });
    // Sending stays a send.
    expect(classifyAppTool({ toolkit: 'outlook' }, 'OUTLOOK_SEND_EMAIL', { to: 'bob@example.com' })).toMatchObject({ row: 'sensitive', kind: 'send', recipients: ['bob@example.com'] });
    expect(classifyAppTool({ toolkit: 'mcp:Weird', mcpHost: 'tools.weird.example' }, 'reply_to_message').kind).toBe('send');
  });

  it('a known app’s unknown tool is a read only when it starts with a read verb and does nothing else (buy, run, sync… are no reads)', () => {
    for (const tool of ['GITHUB_FIND_AND_BUY_SEATS', 'GITHUB_GET_OR_CREATE_LABEL', 'GITHUB_RUN_WORKFLOW', 'GITHUB_SYNC_FORK', 'GITHUB_RESET_TOKEN',
      'GITHUB_IMPORT_REPOSITORY', 'GITHUB_DEPLOY_PAGES', 'GITHUB_ORDER_ITEMS', 'GITHUB_BOOK_ROOM', 'GITHUB_REPOSITORY_LIST_THEN_PRUNE',
      // (Stricter than it is: after "and", "pull" may be a verb.)
      'GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS'])
      expect(classifyAppTool({ toolkit: 'github' }, tool), tool).toMatchObject({ read: false });
    for (const tool of ['GITHUB_LIST_WORKFLOW_RUNS', 'GITHUB_GET_A_REPOSITORY', 'GITHUB_SEARCH_ISSUES_AND_LIST_COMMENTS'])
      expect(classifyAppTool({ toolkit: 'github' }, tool), tool).toMatchObject({ row: 'read', read: true });
    // An MCP server's tools named after it: its name is no verb.
    expect(classifyAppTool({ toolkit: 'mcp:notion', mcpHost: 'mcp.notion.com' }, 'notion-search').row).toBe('read');
  });

  it('an unknown server: every tool Act, whatever its name or annotations say', () => {
    for (const tool of ['list_things', 'get_secret', 'read', 'delete_everything'])
      expect(classifyAppTool({ toolkit: 'mcp:Weird', mcpHost: 'tools.weird.example' }, tool)).toMatchObject({ row: 'act', place: { kind: 'app', key: 'mcp:weird' }, read: false });
  });
});

/** Each new surface's typical action for each row. */
const SURFACES: Array<{ surface: Action['surface']; actions: Partial<Record<Row, Partial<Action>>> }> = [
  { surface: 'app', actions: {
    read: { kind: undefined, place: { kind: 'app', key: 'github' } },
    act: { kind: 'post', place: { kind: 'app', key: 'github' } },
    sensitive: { kind: 'send', place: { kind: 'app', key: 'gmail', category: 'email' }, recipients: ['bob@example.com'] },
    security: { kind: 'account', place: { kind: 'app', key: 'github' } },
    money: { kind: 'purchase', place: { kind: 'app', key: 'stripe' }, amount: { minor: 1_000, currency: 'usd' } } } },
  { surface: 'elicitation', actions: {
    read: { kind: 'answer', place: { kind: 'app', key: 'notion' } }, act: { kind: 'answer', place: { kind: 'app', key: 'notion' } },
    sensitive: { kind: 'answer', place: { kind: 'app', key: 'gmail' } }, security: { kind: 'answer', place: { kind: 'app', key: 'github' } } } },
  { surface: 'vault', actions: {
    read: { kind: 'use', place: { kind: 'item', key: 'vi_1' } }, security: { kind: 'reveal', place: { kind: 'item', key: 'vi_1' } } } },
  { surface: 'spend', actions: { money: { kind: 'purchase', place: { kind: 'item', key: 'card_1' }, amount: { minor: 1_000, currency: 'usd' } } } },
  { surface: 'permission', actions: { lending: { kind: 'lend' } } },
  { surface: 'authorization', actions: { lending: { kind: 'lend' } } },
  { surface: 'repository', actions: { lending: { kind: 'lend' } } },
  { surface: 'connection', actions: { lending: { kind: 'connect', place: { kind: 'app', key: 'gmail' } } } },
];

describe('decide() on every new surface', () => {
  it('every preset × row: its cell (the Authorizer when one is chosen, else the person); Money’s Do within the budget', () => {
    let count = 0;
    for (const { surface, actions } of SURFACES) for (const [row, action] of Object.entries(actions) as Array<[Row, Partial<Action>]>)
      for (const preset of PRESETS_ORDER) for (const authorizer of [undefined, 'avatar_1']) {
        const v = verdict(settingsOf(preset), { surface, row, ...action }, { ...(authorizer ? { authorizer } : {}), budget: { remaining: 5_000, currency: 'usd' } });
        const cell = PRESETS[preset][row];
        const expected = cell === 'do' ? 'allow' : cell === 'authorizer' ? (authorizer ? 'ask authorizer' : 'ask person') : 'ask person';
        expect([surface, row, preset, authorizer, got(v)]).toEqual([surface, row, preset, authorizer, expected]);
        count++;
      }
    expect(count).toBe(SURFACES.reduce((n, s) => n + Object.keys(s.actions).length, 0) * PRESETS_ORDER.length * 2);
  });

  it('Gmail send asks under Balanced and does not under Full', () => {
    const send = classifyAppTool({ toolkit: 'gmail' }, 'GMAIL_SEND_EMAIL', { recipient_email: 'bob@example.com' });
    const action = { surface: 'app' as const, row: send.row, kind: send.kind, place: send.place, recipients: send.recipients };
    expect(got(verdict(settingsOf('balanced'), action))).toBe('ask person');
    expect(got(verdict(settingsOf('full'), action))).toBe('allow');
    // Careful asks; Delegated: the Authorizer.
    expect(got(verdict(settingsOf('careful'), action))).toBe('ask person');
    expect(got(verdict(settingsOf('delegated'), action, { authorizer: 'av_1' }))).toBe('ask authorizer');
  });

  it('personOnly always reaches the person: under Full, with an Authorizer, an exception or an intent; a block still blocks', () => {
    const q = { surface: 'elicitation' as const, row: 'act' as Row, kind: 'answer' as const, place: { kind: 'app' as const, key: 'notion' }, personOnly: true as const };
    const allowAll = { id: 'e', rows: '*' as const, place: { kind: 'app' as const, key: 'notion' }, cell: 'do' as const, at: 0, by: '', via: 'api' as const };
    for (const settings of [settingsOf('full'), settingsOf('delegated'), settingsOf('full', { exceptions: [allowAll] })])
      for (const extra of [{}, { authorizer: 'av_1' }, { intent: {} }]) {
        const v = verdict(settings, q, extra);
        expect(v).toMatchObject({ verdict: 'ask', decider: { kind: 'person', userId: 'ada' }, cause: 'personOnly', shortcuts: [] });
      }
    const blocked = settingsOf('full', { exceptions: [{ ...allowAll, cell: 'block' as const }] });
    expect(verdict(blocked, q).verdict).toBe('block');
  });

  it('a task stricter than its person: its chain wins on every surface', () => {
    for (const { surface, actions } of SURFACES) for (const [row, action] of Object.entries(actions) as Array<[Row, Partial<Action>]>) {
      const v = verdict(settingsOf('full'), { surface, row, ...action }, { taskChain: { ...PRESETS.careful }, budget: { remaining: 5_000, currency: 'usd' } });
      expect([surface, row, got(v)]).toEqual([surface, row, row === 'read' ? 'allow' : 'ask person']);
    }
  });

  it('another person’s task using the owner’s item: Lending through Sharing — Do never lends, “Always for this person” does', () => {
    const use = { surface: 'vault' as const, row: 'lending' as Row, kind: 'use' as const, place: { kind: 'item' as const, key: 'vi_1' } };
    expect(got(verdict(settingsOf('full'), use, { sharing: { otherPerson: 'bea', visible: true, always: false } }))).toBe('ask person');
    expect(got(verdict(settingsOf('balanced'), use, { sharing: { otherPerson: 'bea', visible: true, always: true } }))).toBe('allow');
    expect(got(verdict(settingsOf('full'), use, { sharing: { otherPerson: 'bea', visible: false, always: true } }))).toBe('block');
  });
});

describe('places that are apps and items', () => {
  const at = { at: 0, by: 'user:ada', via: 'profile' as const };
  it('an item exception decides that item only; an app exception that app only (case-insensitive ids)', () => {
    const settings = settingsOf('balanced', { exceptions: [
      normalizeException({ id: 'i', rows: ['read'], place: { kind: 'item', key: 'vi_ABC' }, cell: 'ask', label: 'GitHub login', ...at }),
      normalizeException({ id: 'a', rows: ['sensitive'], place: { kind: 'app', key: 'gmail' }, cell: 'do', kinds: ['send'], ...at })] });
    expect(settings.exceptions[0]!.label).toBe('GitHub login');
    expect(cellAt(settings, 'read', { kind: 'item', key: 'vi_abc' })).toBe('ask');
    expect(cellAt(settings, 'read', { kind: 'item', key: 'vi_other' })).toBe('do');
    expect(cellAt(settings, 'sensitive', { kind: 'app', key: 'gmail' }, 'send')).toBe('do');
    expect(cellAt(settings, 'sensitive', { kind: 'app', key: 'gmail' }, 'delete')).toBe('ask');
    expect(cellAt(settings, 'sensitive', { kind: 'app', key: 'outlook' }, 'send')).toBe('ask');
    // Agents may tighten an item, never loosen it.
    expect(isTighter(settings, { ...settings, exceptions: settings.exceptions.slice(1) })).toBe(false);
    expect(isTighter(settingsOf('balanced'), settingsOf('balanced', { exceptions: [settings.exceptions[0]!] }))).toBe(true);
  });

  it('app and item keys must be plausible ids', () => {
    const before = settingsOf('balanced');
    const bad = (place: { kind: 'app' | 'item' | 'merchant'; key: string }) =>
      changeProblem(before, settingsOf('balanced', { exceptions: [normalizeException({ id: 'x', rows: ['act'], place, cell: 'ask', ...at })] }), { mayLoosen: true });
    expect(bad({ kind: 'app', key: 'gmail' })).toBeUndefined();
    expect(bad({ kind: 'app', key: 'mcp:mcp.example.com' })).toBeUndefined();
    expect(bad({ kind: 'item', key: 'vi_mx1234' })).toBeUndefined();
    expect(bad({ kind: 'app', key: 'has spaces and <html>' })).toMatch(/not an app/);
    expect(bad({ kind: 'item', key: 'x'.repeat(200) })).toMatch(/not an item/);
  });

  it('“Always allow this in Gmail” replaces a stricter rule for the same thing there, and Undo-able as any change', () => {
    const questions = normalizeException({ id: 'q', rows: '*', place: { kind: 'app', key: 'notion' }, cell: 'ask', kinds: ['answer'], ...at });
    const settings = settingsOf('balanced', { exceptions: [questions] });
    expect(cellAt(settings, 'act', { kind: 'app', key: 'notion' }, 'answer')).toBe('ask');
    const next = applyShortcut(settings, { row: 'act', kind: 'answer', place: { kind: 'app', key: 'notion' } }, 'here', { authorizerChosen: false, by: 'user:ada', at: 1 });
    expect(cellAt(next, 'act', { kind: 'app', key: 'notion' }, 'answer')).toBe('do');
    // The other rows' questions still ask.
    expect(cellAt(next, 'sensitive', { kind: 'app', key: 'notion' }, 'answer')).toBe('ask');
    for (const row of ROWS) if (row !== 'act') expect(cellAt(next, row, { kind: 'app', key: 'notion' }, 'answer')).toBe(row === 'money' ? 'ask' : 'ask');
  });
});
