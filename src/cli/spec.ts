/**
 * Every command, subcommand and flag of the tavya CLI, in one place (wiki
 * features/tavya-cli § Completion). Argument parsing takes each command's
 * options from here (`parseOptions`), shell completion walks it
 * (`completion.ts`), and tests/cli-spec.test.ts fails when a command, subcommand
 * or flag the CLI handles is missing here, or when the help text and this disagree.
 *
 * A flag's `value` says what it takes, so completion knows what to offer:
 * - none: a switch (`negatable`: `--no-<name>` is meant too);
 * - 'text': free text: nothing is offered, and never file names;
 * - 'file' / 'dir': local paths; 'command': a command line (after `--`);
 * - 'account', 'server': this computer's sign-ins (local);
 * - 'project', 'target' (a project, or one of its tasks), 'task', 'secret', 'organization': from
 *   the completion cache, which ordinary commands fill (never the network on Tab);
 * - 'resource', 'repository': the workspace's own (local);
 * - 'shell'; or a list: those words.
 */

export type ValueKind = 'text' | 'file' | 'dir' | 'command' | 'account' | 'server' | 'project' | 'target' | 'task' | 'secret'
  | 'resource' | 'repository' | 'organization' | 'shell' | readonly string[];

export interface FlagSpec {
  name: string;
  short?: string;
  /** What it takes; none: a switch. */
  value?: ValueKind;
  multiple?: boolean;
  /** A switch on by default: `--no-<name>` (described by `negated`) turns it off. */
  negatable?: boolean;
  negated?: string;
  /** A former name or an internal flag: parsed, never offered nor in the help. */
  hidden?: boolean;
  about: string;
}

export interface ArgSpec {
  name: string;
  value: ValueKind;
  /** May be left out: a word that does not look like it (a task: `12`, `#12`, `org/p#12`, `task_…`) is the next argument. */
  optional?: boolean;
  /** Takes every word from here on. */
  rest?: boolean;
}

export interface CommandSpec {
  name: string;
  aliases?: string[];
  about: string;
  flags?: FlagSpec[];
  /** Its words, when no subcommand is named (also a command without subcommands). */
  args?: ArgSpec[];
  commands?: CommandSpec[];
  /** What follows `--` (run, exec). */
  passthrough?: ValueKind;
  hidden?: boolean;
}

const SHELLS = ['bash', 'zsh', 'fish'] as const;
export { SHELLS };

/** Flags every command takes. */
export const GLOBAL_FLAGS: FlagSpec[] = [
  { name: 'url', value: 'server', about: 'The tavya server' },
  { name: 'account', value: 'account', multiple: true, about: 'Act as this account (or TAVYA_ACCOUNT)' },
  { name: 'json', about: 'Print JSON' },
  { name: 'quiet', short: 'q', about: 'No progress or notes' },
  { name: 'verbose', about: 'Each file' },
  { name: 'help', short: 'h', about: 'Help' },
  { name: 'version', short: 'v', about: 'The version' },
  { name: 'browser', negatable: true, about: 'Open the sign-in page in a browser', negated: 'Only print the sign-in link' },
  { name: 'token', value: 'text', hidden: true, about: 'Act with this token (or TAVYA_TOKEN)' },
];

const task = (optional = true): ArgSpec => ({ name: 'task', value: 'task', optional });
const project: FlagSpec = { name: 'project', value: 'project', multiple: true, about: 'In this project (<org>/<project>)' };
const agent: FlagSpec = { name: 'agent', value: ['do', 'responder', 'confirm'], about: 'Which of its agents' };
const role: FlagSpec = { name: 'role', value: 'text', hidden: true, about: 'Former name of --agent' };
const sharing: FlagSpec[] = [
  { name: 'visible', value: ['org', 'private'], about: 'Visible to your organizations, or only you' },
  { name: 'own', value: ['allow', 'ask'], about: 'Your own tasks use it without asking, or ask' },
  { name: 'decides', value: ['me', 'authorizer'], about: 'Who decides others’ requests' },
  { name: 'unshare', value: 'text', about: 'Stop always sharing with this person (user id)' },
];
const attempt: FlagSpec = { name: 'attempt', value: 'text', about: 'Of this attempt' };
const body: FlagSpec[] = [
  { name: 'body', value: 'text', about: 'Its markdown body' },
  { name: 'body-file', value: 'file', about: 'Its body from a file' },
];

/** The task's Status card (`tavya task status`, `tavya todo`). */
function statusCard(name: string, aliases?: string[]): CommandSpec {
  return {
    name, ...(aliases ? { aliases } : {}), about: 'The task’s Status card', args: [task()],
    flags: [{ name: 'all', about: 'Also what was put away; with seen: everything new' }],
    commands: [
      { name: 'list', aliases: ['ls'], about: 'Every item', args: [task()] },
      { name: 'show', about: 'One item in full', args: [task(), { name: 'id', value: 'text' }] },
      { name: 'add', about: 'Add one (default the agent’s work)', args: [task(), { name: 'title', value: 'text', rest: true }], flags: [
        { name: 'you', about: 'Under Needs you' }, { name: 'info', about: 'Under Info' },
        { name: 'section', value: ['you', 'answers', 'info', 'work'], about: 'Under this section' }, ...body] },
      { name: 'edit', about: 'Change one you added', args: [task(), { name: 'id', value: 'text' }],
        flags: [{ name: 'title', value: 'text', about: 'Its title' }, ...body] },
      { name: 'set', about: 'Set a work status', args: [task(), { name: 'id', value: 'text' }, { name: 'status', value: ['todo', 'working', 'blocked', 'done', 'dropped'] }], flags: [
        { name: 'note', value: 'text', about: 'One line: on what, or why' },
        { name: 'waits-on', value: 'text', about: 'The item or task (#N) it waits on' },
        { name: 'by', value: 'text', about: 'The task doing it (#N or id)' }] },
      { name: 'done', about: 'Tick a step', args: [task(), { name: 'id', value: 'text' }] },
      { name: 'undo', about: 'Untick it', args: [task(), { name: 'id', value: 'text' }] },
      { name: 'rm', about: 'Delete one you added', args: [task(), { name: 'id', value: 'text' }] },
      { name: 'seen', about: 'Mark seen', args: [task(), { name: 'id', value: 'text', rest: true }] },
      { name: 'unseen', about: 'Mark new again', args: [task(), { name: 'id', value: 'text', rest: true }] },
      { name: 'now', about: 'Set the Now line', args: [task(), { name: 'text', value: 'text', rest: true }] },
      { name: 'order', about: 'Put these first', args: [task(), { name: 'id', value: 'text', rest: true }] },
      { name: 'dismiss', about: 'Put it aside', args: [task(), { name: 'id', value: 'text' }] },
    ],
  };
}

const PROVIDERS = ['any', 'none', 'e2b', 'daytona', 'fly', 'hetzner', 'aws', 'gcp', 'agent37'];

export const COMMANDS: CommandSpec[] = [
  // ── Workspaces
  { name: 'clone', about: 'Clone a project or task', args: [{ name: 'project', value: 'target' }, { name: 'dir', value: 'dir' }], flags: [
    { name: 'resources', negatable: true, about: 'Data too', negated: 'Without data' },
    { name: 'secrets', negatable: true, about: 'Secrets too', negated: 'Without secrets' },
    { name: 'git-via-tavya', about: 'Git through tavya: no GitHub account needed' }] },
  { name: 'pull', about: 'Bring the workspace up to date', flags: [
    { name: 'force', about: 'Discard local edits; check every data file' },
    { name: 'resources', negatable: true, about: 'Data too', negated: 'Without data' },
    { name: 'secrets', negatable: true, about: 'Secrets too', negated: 'Without secrets' }] },
  { name: 'push', about: 'Push commits and changed data', flags: [
    { name: 'overwrite', about: 'Replace what changed there' },
    { name: 'git', negatable: true, about: 'Commits too', negated: 'Without commits' },
    { name: 'resources', negatable: true, about: 'Data too', negated: 'Without data' }] },
  { name: 'status', aliases: ['st'], about: 'Repositories, data and secrets at a glance' },
  { name: 'diff', about: 'Files changed in data', args: [{ name: 'resource', value: 'resource' }] },
  { name: 'run', about: 'Run with the project’s secrets', args: [{ name: 'command', value: 'command', rest: true }], passthrough: 'command' },
  { name: 'env', about: 'Print the environment secrets', flags: [{ name: 'format', value: ['dotenv', 'shell', 'json'], about: 'How to print them' }] },
  { name: 'setup', about: 'Run the project’s install commands' },
  { name: 'secrets', aliases: ['secret'], about: 'Manage project secrets', flags: [project], commands: [
    { name: 'list', aliases: ['ls'], about: 'Its secrets' },
    { name: 'set', about: 'Set one (value on stdin)', args: [{ name: 'name', value: 'secret' }], flags: [
      { name: 'value', value: 'text', about: 'The value (else stdin)' },
      { name: 'file', value: 'text', about: 'As this file in the repository' },
      { name: 'repository', value: 'repository', about: 'In this repository' }] },
    { name: 'import', about: 'Import a .env file', args: [{ name: 'file', value: 'file' }],
      flags: [{ name: 'file', value: 'text', about: 'As this file in the repository' }, { name: 'repository', value: 'repository', about: 'In this repository' }] },
    { name: 'rm', aliases: ['delete'], about: 'Delete one', args: [{ name: 'name', value: 'secret' }] }] },
  { name: 'import', about: 'Make a local checkout a tavya project', args: [{ name: 'dir', value: 'dir' }], flags: [
    { name: 'data', short: 'd', value: 'file', multiple: true, about: 'Keep this as data' },
    { name: 'secret', value: 'file', multiple: true, about: 'Keep this as a secret file' },
    { name: 'skip', value: 'file', multiple: true, about: 'Leave this out' },
    { name: 'name', value: 'text', about: 'The project’s name' },
    { name: 'organization', value: 'organization', about: 'In this organization' },
    { name: 'github', value: 'text', about: 'The GitHub account for its repositories' },
    { name: 'dry-run', about: 'Only say what it would do' }, { name: 'yes', short: 'y', about: 'Without asking' }] },
  { name: 'add', about: 'Keep more ignored files in the project', args: [{ name: 'path', value: 'file', rest: true }], flags: [
    { name: 'data', short: 'd', value: 'file', multiple: true, about: 'As data' },
    { name: 'secret', value: 'file', multiple: true, about: 'As a secret file' }] },
  { name: 'untrack', about: 'Stop keeping data or a secret file', args: [{ name: 'path', value: 'file', rest: true }],
    flags: [{ name: 'yes', short: 'y', about: 'Without asking' }] },

  // ── Tasks
  { name: 'task', aliases: ['tasks'], about: 'Start, follow and steer tasks', flags: [project], commands: [
    { name: 'new', aliases: ['create'], about: 'Start a task', args: [{ name: 'prompt', value: 'text', rest: true }], flags: [
      { name: 'title', value: 'text', about: 'Its title' },
      { name: 'template', value: 'text', about: 'From a template (number or name)' },
      { name: 'prompt', value: 'text', about: 'Its prompt (the words are its title)' },
      { name: 'prompt-file', value: 'file', about: 'Its prompt from a file' },
      { name: 'workflow', value: 'text', hidden: true, about: 'Its workflow' },
      { name: 'draft', about: 'Saved, not started' },
      { name: 'computer', value: PROVIDERS, about: 'On this computer' },
      { name: 'cpu', value: 'text', about: 'At least this many CPUs' },
      { name: 'memory', value: 'text', about: 'At least this much memory (GB)' },
      { name: 'disk', value: 'text', about: 'At least this much disk (GB)' },
      { name: 'region', value: ['eu', 'us'], about: 'In this region' },
      { name: 'network', value: ['full', 'basic'], about: 'Its network' },
      { name: 'max-price', value: 'text', about: 'Never dearer than this ($/h)' },
      { name: 'dry-run', about: 'Only say where it would run' }] },
    { name: 'list', aliases: ['ls'], about: 'Open tasks', flags: [{ name: 'all', about: 'Finished ones too' }] },
    { name: 'templates', about: 'The templates' },
    { name: 'show', aliases: ['view'], about: 'Its state', args: [task()] },
    { name: 'open', about: 'Open it in the browser', args: [task()] },
    { name: 'logs', aliases: ['events'], about: 'Its events', args: [task()], flags: [{ name: 'follow', short: 'f', about: 'Keep following' }] },
    { name: 'say', aliases: ['message'], about: 'Send its agent a message', args: [task(), { name: 'message', value: 'text', rest: true }], flags: [agent, role] },
    { name: 'confirm', about: 'Confirm its Review (it lands)', args: [task()], flags: [attempt] },
    { name: 'cancel', about: 'Cancel it', args: [task()] },
    { name: 'retry', about: 'Retry a failed step', args: [task()] },
    { name: 'rename', about: 'Rename it', args: [task(), { name: 'title', value: 'text', rest: true }], flags: [{ name: 'title', value: 'text', about: 'Its title' }] },
    { name: 'retire', about: 'Stop a CEO for good', args: [task()] },
    { name: 'files', about: 'Its files, read-only', args: [task(), { name: 'path', value: 'text' }], flags: [attempt] },
    { name: 'cat', about: 'Read one of its files', args: [task(), { name: 'path', value: 'text' }], flags: [attempt,
      { name: 'offset', value: 'text', about: 'From this line' }, { name: 'limit', value: 'text', about: 'This many lines' }] },
    { name: 'grep', about: 'Search its files', args: [task(), { name: 'pattern', value: 'text' }, { name: 'path', value: 'text' }], flags: [attempt] },
    { name: 'history', about: 'Search its whole history', args: [task(), { name: 'words', value: 'text', rest: true }], flags: [
      { name: 'limit', value: 'text', about: 'At most this many' }, { name: 'at', value: 'text', about: 'Around this hit' },
      { name: 'type', value: ['message', 'step'], about: 'Only messages or steps' }] },
    statusCard('status'),
  ] },
  { ...statusCard('todo', ['todos']), hidden: true },
  { name: 'bookmark', aliases: ['bookmarks'], about: 'Its bookmarked messages', args: [task()], flags: [agent, role], commands: [
    { name: 'list', aliases: ['ls'], about: 'Every bookmark', args: [task()] },
    { name: 'show', about: 'One in full', args: [task(), { name: 'message-id', value: 'text' }] },
    { name: 'add', about: 'Bookmark a message', args: [task(), { name: 'message-id', value: 'text' }] },
    { name: 'rm', about: 'Remove a bookmark', args: [task(), { name: 'message-id', value: 'text' }] }] },
  { name: 'emit', about: 'Record a project event', args: [{ name: 'type', value: 'text' }], flags: [
    { name: 'data', short: 'd', value: 'text', multiple: true, about: 'Its payload: JSON, @file or @-' },
    { name: 'key', value: 'text', about: 'Repeats with this key do nothing' },
    { name: 'subject', value: 'text', about: 'A link to what it is about' }, project] },
  { name: 'attach', about: 'A terminal in the task’s world', args: [task()], flags: [{ name: 'ticket', value: 'text', hidden: true, about: 'A one-time ticket from the console' }] },
  { name: 'diagnose', about: 'What its agents left in its world', args: [task()] },
  { name: 'exec', about: 'Run one command in the task’s world', args: [task()], passthrough: 'text',
    flags: [{ name: 'cwd', value: 'text', hidden: true, about: 'In this folder of the world' }] },
  { name: 'preview', about: 'Open a port of its world', args: [task()], flags: [{ name: 'port', value: 'text', about: 'This port' }] },
  { name: 'fork', about: 'A new task remembering this one', args: [task()], flags: [
    { name: 'at', value: 'text', about: 'Up to this message' }, { name: 'prompt', value: 'text', about: 'What it should do' },
    { name: 'prompt-file', value: 'file', hidden: true, about: 'Its prompt from a file' },
    { name: 'draft', about: 'Saved, not started' }, agent, role,
    { name: 'attempt', about: 'A new attempt of that task instead' }] },
  { name: 'resume', about: 'Continue its agent’s conversation here', args: [task()], flags: [
    { name: 'copy', about: 'Continue a copy' }, { name: 'fork', hidden: true, about: 'Former name of --copy' }, agent, role,
    { name: 'print', hidden: true, about: 'Only print the command' }] },

  // ── Account
  { name: 'projects', aliases: ['project'], about: 'Projects you can open', args: [{ name: 'list', value: ['list'] }],
    flags: [{ name: 'organization', value: 'organization', about: 'Only this organization’s' }] },
  { name: 'open', about: 'Open the project or task in the browser', args: [{ name: 'project', value: 'target' }] },
  { name: 'login', about: 'Add an account', flags: [{ name: 'name', value: 'text', about: 'Name this sign-in' }] },
  { name: 'accounts', aliases: ['account'], about: 'Your accounts here', flags: [{ name: 'names', hidden: true, about: 'Only their names' }] },
  { name: 'use', about: 'Act as this account from now on', args: [{ name: 'account', value: 'account' }] },
  { name: 'logout', about: 'Sign an account out here', args: [{ name: 'account', value: 'account' }], flags: [
    { name: 'all', about: 'Every account' },
    { name: 'everywhere', about: 'End every session and sign-in of yours' }, { name: 'yes', short: 'y', about: 'Without asking' }] },
  { name: 'whoami', about: 'Who you are acting as' },
  { name: 'token', aliases: ['tokens'], about: 'Tokens for CI and scripts', commands: [
    { name: 'create', about: 'Make one', flags: [
      { name: 'name', value: 'text', about: 'Its name' }, { name: 'role', value: 'text', about: 'Its role' },
      { name: 'level', value: 'text', hidden: true, about: 'Former name of --role' }, project,
      { name: 'organization', value: 'organization', about: 'In this organization' },
      { name: 'expires', value: 'text', about: 'In this many days, or never' }] },
    { name: 'list', aliases: ['ls'], about: 'Your tokens and sign-ins' },
    { name: 'revoke', aliases: ['rm'], about: 'Revoke one', args: [{ name: 'id', value: 'text' }] }] },
  { name: 'personal', aliases: ['mine'], about: 'Your own logins, keys and cards', commands: [
    { name: 'list', aliases: ['ls'], about: 'Your items' },
    { name: 'add', about: 'Add one', args: [{ name: 'name', value: 'text', rest: true }], flags: [
      { name: 'type', value: ['login', 'api-key', 'ssh-key', 'env', 'note'], about: 'What it is' },
      { name: 'site', value: 'text', multiple: true, about: 'For this site' },
      { name: 'user', value: 'text', about: 'Its user name' },
      { name: 'value', value: 'text', about: 'Its secret (else --file or stdin)' },
      { name: 'file', value: 'file', about: 'Its secret from a file' },
      { name: 'private', about: 'Only you' }] },
    { name: 'share', about: 'Who may use it', args: [{ name: 'id', value: 'text' }], flags: sharing },
    { name: 'show', aliases: ['reveal'], about: 'Print its secret', args: [{ name: 'id', value: 'text' }] },
    { name: 'rm', aliases: ['delete'], about: 'Delete it', args: [{ name: 'id', value: 'text' }] },
    { name: 'authorizer', aliases: ['authorizers', 'authorized-agent', 'authorized-agents', 'avatar', 'avatars'],
      about: 'The Authorizer deciding for your items', args: [{ name: 'organization', value: 'text' }, { name: 'task', value: 'text' }] },
    { name: 'apps', aliases: ['app'], about: 'Your own app accounts', commands: [
      { name: 'list', aliases: ['ls'], about: 'Every one' },
      { name: 'share', about: 'Who may use it', args: [{ name: 'id', value: 'text' }], flags: sharing }] },
    { name: 'managers', aliases: ['manager'], about: 'Your linked password managers', commands: [
      { name: 'list', aliases: ['ls'], about: 'Every one' },
      { name: 'link', about: 'Link one (token on stdin)', args: [{ name: 'kind', value: ['1password', 'bitwarden'] }], flags: [
        { name: 'name', value: 'text', about: 'Its name' },
        { name: 'bitwarden-org', value: 'text', about: 'The Bitwarden organization id' },
        { name: 'region', value: ['us', 'eu'], about: 'The Bitwarden region' }] },
      { name: 'browse', aliases: ['items'], about: 'Its items', args: [{ name: 'id', value: 'text' }, { name: 'query', value: 'text', rest: true }] },
      { name: 'add', about: 'Reference one of its items', args: [{ name: 'id', value: 'text' }, { name: 'ref', value: 'text' }], flags: [
        { name: 'type', value: ['login', 'api-key', 'ssh-key', 'env', 'note'], about: 'What it is' },
        { name: 'name', value: 'text', about: 'Its name' }, { name: 'private', about: 'Only you' }] },
      { name: 'rm', aliases: ['unlink', 'delete'], about: 'Unlink it', args: [{ name: 'id', value: 'text' }] }] },
    { name: 'cards', aliases: ['card'], about: 'Your own payment cards', commands: [
      { name: 'list', aliases: ['ls'], about: 'Every one' },
      { name: 'add', about: 'Register one (details on stdin)', args: [{ name: 'name', value: 'text', rest: true }], flags: [
        { name: 'limit', value: 'text', about: 'Your budget for it' }, { name: 'currency', value: 'text', about: 'Its currency (usd)' },
        { name: 'private', about: 'Only you' }] },
      { name: 'share', about: 'Who may use it', args: [{ name: 'id', value: 'text' }], flags: sharing },
      { name: 'limit', about: 'Change your budget for it', args: [{ name: 'id', value: 'text' }, { name: 'amount', value: 'text' }] },
      { name: 'rm', aliases: ['delete'], about: 'Remove it', args: [{ name: 'id', value: 'text' }] },
      { name: 'approve', about: 'Approve a payment (opens your browser)', args: [{ name: 'id', value: 'text' }], flags: [{ name: 'always', about: 'And every later one like it' }] },
      { name: 'deny', about: 'Deny a payment (opens your browser)', args: [{ name: 'id', value: 'text' }] }] }] },
  { name: 'relay', about: 'Route your agents’ browsing through this computer', flags: [
    { name: 'name', value: 'text', about: 'Its name (default: this computer’s)' },
    { name: 'allow-lan', value: 'text', multiple: true, about: 'Also reach this LAN host[:port]' },
    { name: 'max-connections', value: 'text', about: 'At most this many connections' },
    { name: 'max-mbps', value: 'text', about: 'At most this many Mbit/s' },
    { name: 'daily-gb', value: 'text', about: 'At most this many GB a day' },
    { name: 'tavya-browser', negatable: true, about: 'Open tavya’s browser for agents here (default)', negated: 'Route browsing only' },
    { name: 'install', about: 'Keep it running as a service' }, { name: 'uninstall', about: 'Remove that service' },
    { name: 'service', hidden: true, about: 'Run as the service' }], commands: [
    { name: 'status', about: 'Whether your relay is online' },
    { name: 'log', about: 'Which task reached which host' },
    { name: 'share', about: 'Who may browse through it', flags: sharing }] },
  { name: 'api', about: 'Any API call', args: [{ name: 'method', value: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, { name: 'path', value: 'text' }], flags: [
    { name: 'data', short: 'd', value: 'text', multiple: true, about: 'Its body: JSON, @file or @-' },
    { name: 'list', about: 'Print the catalog' }] },
  { name: 'glossary', about: 'What a tavya word means', args: [{ name: 'word', value: 'text' }] },
  { name: 'git-credential', about: 'Git credential helper', args: [{ name: 'operation', value: ['get', 'store', 'erase'] }] },
  { name: 'completion', about: 'Shell completion', args: [{ name: 'shell', value: 'shell' }], flags: [
    { name: 'install', about: 'Turn it on for your shell' },
    { name: 'check', about: 'Whether it is on and working' }] },
  { name: 'help', about: 'Help', hidden: true },
  { name: '__complete', about: 'What Tab offers (the shell scripts call it)', hidden: true },
  { name: '__refresh-completion', about: 'Refresh the completion cache (in the background)', hidden: true },
];

/** The command a word names (its name or an alias). */
export function findCommand(word: string | undefined, among: CommandSpec[] = COMMANDS): CommandSpec | undefined {
  if (!word) return undefined;
  return among.find((command) => command.name === word || command.aliases?.includes(word));
}

/** A command and everything under it. */
export function descendants(command: CommandSpec): CommandSpec[] {
  return [command, ...(command.commands ?? []).flatMap(descendants)];
}

/** Every flag a command takes anywhere in it, by name (with the global ones). */
export function commandFlags(command: CommandSpec | undefined): Map<string, FlagSpec> {
  const flags = new Map<string, FlagSpec>();
  const add = (flag: FlagSpec, where: string) => {
    const seen = flags.get(flag.name);
    if (seen && (Boolean(seen.value) !== Boolean(flag.value) || Boolean(seen.multiple) !== Boolean(flag.multiple) || seen.short !== flag.short))
      throw new Error(`spec: --${flag.name} of ${where} is not the same flag as elsewhere in it`);
    if (!seen) flags.set(flag.name, flag);
  };
  for (const flag of GLOBAL_FLAGS) add(flag, 'tavya');
  for (const node of command ? descendants(command) : []) for (const flag of node.flags ?? []) add(flag, node.name);
  return flags;
}

type ParseOptions = Record<string, { type: 'string' | 'boolean'; short?: string; multiple?: boolean }>;

/** `node:util` parseArgs options for a command: its own flags, its subcommands', and the global ones (only those without one). */
export function parseOptions(command: CommandSpec | undefined): ParseOptions {
  const options: ParseOptions = {};
  for (const flag of commandFlags(command).values())
    options[flag.name] = { type: flag.value ? 'string' : 'boolean', ...(flag.short ? { short: flag.short } : {}), ...(flag.multiple ? { multiple: true } : {}) };
  return options;
}

/** Flags that take a value anywhere: what may follow one is its value, not a command. */
const VALUED = (() => {
  const long = new Set<string>(); const short = new Set<string>();
  for (const flag of [...GLOBAL_FLAGS, ...COMMANDS.flatMap(descendants).flatMap((node) => node.flags ?? [])])
    if (flag.value) { long.add(flag.name); if (flag.short) short.add(flag.short); }
  return { long, short };
})();

/** The command an argument list names: its first word that is neither a flag nor a flag's value. */
export function commandWord(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') return undefined;
    if (word.startsWith('--')) { if (!word.includes('=') && VALUED.long.has(word.slice(2))) i++; continue; }
    if (word.startsWith('-') && word.length > 1) { if (VALUED.short.has(word.at(-1)!)) i++; continue; }
    return word;
  }
  return undefined;
}
