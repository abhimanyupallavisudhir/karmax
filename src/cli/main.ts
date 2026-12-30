import fs from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { Api, CLI_CLIENT_ID, HttpError, resolveServer, tokenCredential } from './api.js';
import { accountName, Credentials, matchAccounts, type Account, type AccountUser, type StoredCredential } from './config.js';
import { revokeCredential } from './service-accounts.js';
import { completeCommand } from './completion.js';
import { REFRESH_BUDGET_MS, refreshCompletion } from './completion-cache.js';
import { completionCommand } from './completion-install.js';
import { commandWord, findCommand, parseOptions } from './spec.js';
import { parseRef, type Target } from './refs.js';
import { CliError, EXIT, interactive, output, readStdin, type Output } from './util.js';
import { Workspace } from './workspace.js';
import { accounts, login, logout, logoutEverywhere, pickAccount, token, use, whoami } from './commands/auth.js';
import { clone, diff, pull, push, status, workspaceManifest } from './commands/sync.js';
import { env, run, secrets, setup } from './commands/env.js';
import { personal, PERSONAL_HELP } from './commands/personal.js';
import { attach, bookmark, fork, openUrl, projects, projectUrl, resolveTask, resume, task, taskUrl, todo } from './commands/tasks.js';
import { importProject } from './commands/import.js';
import { add, untrack } from './commands/track.js';
import { diagnose, exec, preview } from './commands/world.js';
import { gitCredential } from './commands/git-credential.js';
import { emit } from './commands/events.js';
import { glossary } from './commands/glossary.js';
import { relay, RELAY_HELP } from './commands/relay.js';
import { longRunning, PACKAGING, UPDATE_CHECK_EVERY_MS, updateCheck, updateCheckWanted } from './update.js';
import { autoUpdates, delegate } from './self-update.js';
import { VERSION } from './version.js';

export { VERSION } from './version.js';

const HELP = `tavya — work on tavya projects and tasks from your own machine

Usage: tavya <command> [options]

Workspaces (a project or task, assembled as its cloud world is)
  clone <org>/<project>[#<task>] [dir]   Repositories, the wiki, data and secret files
                                         (--git-via-tavya: no GitHub account needed, if your organization allows it;
                                         --no-resources, --no-secrets: without data, without secret files)
  pull                                   Bring repositories, data and secrets up to date
       [--force]                         … discarding local edits, and checking every data file's contents
       [--no-resources] [--no-secrets]   … only some of them
  push                                   Push commits and changed data (into the task's world, in a task)
       [--overwrite] [--no-git] [--no-resources]   … replacing what changed there; only some of them
  status                                 Repositories, data and secrets at a glance
  diff [resource]                        Files changed in data since the last pull or push
  run -- <command>                       Run with the project's secrets in the environment
  env [--format dotenv|shell|json]       Print the environment secrets
  setup                                  Run the project's install commands
  secrets list|set|import|rm             Manage project secrets (values are write-only)
          [--project <org>/<project>]    … of another project; set|import [--repository <name>] [--file <path>]: as a file there
  import [dir]                           Make a local checkout, or a folder of them, a tavya project:
                                         GitHub repositories (created if missing), unpushed commits,
                                         and what Git ignores as secrets and data. The folder becomes
                                         the workspace. --data/--secret/--skip <path> adjust; --dry-run;
                                         --name, --organization, --github <account> for a new project
  add <path>… [--data|--secret <path>]   Keep more ignored files in the project (data is pushed now)
  untrack <path>…                        Stop keeping data or a secret file in the project (files stay)

Tasks
  task new <prompt> [--title <title>]   Start a task (in the workspace's project, or --project); without
                                         --title it is named by its prompt. With --prompt, --prompt-file
                                         or stdin, the words are its title
           [--template <number|name>]    … from a template, as numbered by 'task templates'
           [--draft]                     … saved, not started: run it later
           [--computer any|none|<provider>]  … on a computer: any (tavya picks one with room), none
                                         (no computer: only tavya's own tools; starts in seconds) or e.g. aws,
           [--cpu N] [--memory GB] [--disk GB] [--region eu|us]   and at least this size
           [--network full|basic]        … basic: registries, Git, AI APIs are enough
           [--max-price <$/h>]           … never on a computer dearer than this an hour of compute credit
           [--dry-run]                   … only say where it would run and what an hour costs
  task list|templates|show|open|logs [-f]|say   Follow and steer tasks; list the templates
  task finish|cancel|retry [<task>]      Finish its Review (its work lands, the task ends), cancel it, or retry a failed step
  task rename [<task>] [<title>]         Rename it, at any stage (no title: named by its prompt again)
  task retire [<task>]                   Stop a CEO for good; it has no cancel
  task files [<task>] [path]             A task's files, read-only, from its latest state (live, else as
  task cat [<task>] <path>               last saved, else its branch); never wakes it [--attempt <n>]
  task grep [<task>] <pattern> [path]    … [--offset <line> --limit <lines>] for cat
  task history [<task>] [words]          Search a task's whole history (messages, steps, every attempt, a fork's
                                         inherited part); without words its newest [--limit <n>], or --at <ref>
                                         to read around a hit [--type message|step]
  task status [<task>] [--all]           The task's Status card: Needs you, Answers, Info, the agent's work (also: todo)
  task status show [<task>] <id>         One item in full, its markdown body
  task status add [<task>] <title> [--you|--info|--section <s>]   Add one (default the agent's work) [--body <md>|--body-file <f>]
  task status edit [<task>] <id> [--title <t>] [--body <md>|--body-file <f>]   Change one you added
  task status set [<task>] <id> <status> Work status: todo|working|blocked|done|dropped [--note <line>] [--waits-on <id|#N>] [--by <#N|id>: the task doing it]
  task status done|undo|rm [<task>] <id> Tick a step, untick it, or delete one you added
  task status seen|unseen [<task>] <id>… Mark seen, or new again (--all: everything new)
  task status now [<task>] <text>        Set the Now line ('' clears it)
  task status dismiss [<task>] <id>      Ignore a request, put a question or step aside, put an item away
  bookmark [<task>]                      Its bookmarked messages (shared; also under Artifacts in Files)
  bookmark show|add|rm [<task>] <message-id> [--agent <name>]  Read one in full, bookmark a message, or remove one
  emit <type> [-d <json>|@file|@-]       Record a project event; tasks waiting on it start runs
                                         (--key collapses repeats, --subject links what it is about)
  attach [<task>]                        A terminal in the task's cloud world
  diagnose [<task>]                      Read what its agents left in its world (startup journals,
                                         processes, stderr): read-only, before reaching for exec
  exec [<task>] -- <command>             Run one command in the task's cloud world
  preview [<task>] [--port <n>]          Open a port of the task's world in the browser
  fork [<task>] [--at <message id>]      A new task whose agent remembers this one's conversation, whole or
                                         up to a message (its ids: api GET /api/tasks/<id>/conversation);
                                         at your own message, sends it again. --prompt <text> | --draft, --agent,
                                         --attempt: a new attempt of that task instead of a new task
  resume [<task>] [--copy]               Continue the task's agent conversation here (Claude Code, Codex);
                                         --copy continues a copy, leaving the original session as it is

Account
  projects [--organization <org>]        Projects you can open
  open [<org>/<project>[#<task>]]        Open the workspace's project or task in the browser
  login [--url <server>] [--no-browser]  Add an account (the browser that confirms decides which); it becomes active
        [--account <account>]            … sign this one in again (its sign-in ended)
  accounts                               Your accounts here, the active one marked (*), and whose relay is online
  use <account>                          Act as this account from now on (a name, email or id; accents optional)
  logout [<account>] [--all]             Sign an account out here (default: the active one)
  whoami                                 Who you are acting as
  logout --everywhere [--yes]            End every session and sign-in of yours, and stop the tasks acting for you
  token create|list|revoke               Tokens for CI and scripts (--role, --project, --expires <days|never>)
${PERSONAL_HELP.trimEnd()}
${RELAY_HELP.trimEnd()}
  api <METHOD> <path> [-d <json>|@file]  Any API call (--list prints the catalog)
  glossary [<word>]                      What a tavya word means: the same words as the console's ⓘ tips
  git-credential                         Git credential helper (organizations that allow it)
  completion --install                   Tab completion for your shell (commands, flags, accounts, projects, tasks)
             [bash|zsh|fish] [--check]   … print that shell's script; or say whether it is on and working

Options: --url <server>  --account <account> (or TAVYA_ACCOUNT)  --json  --quiet (-q: no progress)  --verbose (each file)  --help  --version
With several accounts, a task, URL or organization picks the one that can see it (the task's own person first).
Inside a task world, KARMAX_GATEWAY_URL and KARMAX_TOKEN already sign tavya in (and decide the account).
`;

/** Each command's options come from its spec (src/cli/spec.ts): the one list that completion and the help check use too. */
function optionsFor(word: string | undefined) {
  const spec = findCommand(word);
  if (word && !spec) throw new CliError(`unknown command "${word}"\nRun \`tavya --help\`.`, EXIT.usage);
  return parseOptions(spec);
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  // Everything after `--` belongs to the command `run`/`exec` runs.
  const separator = argv.indexOf('--');
  const own = separator >= 0 ? argv.slice(0, separator) : argv;
  const passthrough = separator >= 0 ? argv.slice(separator + 1) : [];
  const word = commandWord(own);
  // `tavya --help <anything>` is the help, whatever follows.
  if (word && !findCommand(word) && own.some((arg) => arg === '--help' || arg === '-h')) { process.stdout.write(HELP); return 0; }
  const options = optionsFor(word);
  let parsed;
  try { parsed = parseArgs({ args: own, options, allowPositionals: true, allowNegative: true, strict: true }); }
  catch (error) {
    // A flag of another command: say whose it is not.
    const unknown = (error as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? /Unknown option '([^']+)'/.exec((error as Error).message)?.[1] : undefined;
    throw new CliError(unknown ? `${word ? `tavya ${word}` : 'tavya'} takes no ${unknown}\nRun \`tavya --help\`.` : `${(error as Error).message}\nRun \`tavya --help\`.`, EXIT.usage);
  }
  const flags = parsed.values as Record<string, any>;
  const [command, ...args] = parsed.positionals;
  const out = output(Boolean(flags.json), process.stdout, process.stderr, { quiet: Boolean(flags.quiet), verbose: Boolean(flags.verbose) });
  if (flags.version) { out.result({ version: VERSION }, VERSION); return 0; }
  if (!command || flags.help || command === 'help') { process.stdout.write(HELP); return command || flags.help ? 0 : EXIT.usage; }

  const workspace = Workspace.find();
  const credentials = new Credentials();
  // Sign-ins an older tavya left (its one per server) become accounts here, moved, not copied.
  credentials.checkPermissions((text) => out.warn(text));
  // Shell completion stays local and instant: nothing that may reach the network.
  const local = command === 'completion' || (command === 'accounts' && flags.names);
  const migrated = local ? undefined : await credentials.migrate(identify, revokeCredential)
    .catch((error) => { out.warn(`could not move an older tavya’s sign-in in yet: ${(error as Error).message}`); return undefined; });
  for (const left of migrated?.left ?? []) out.warn(left.why === 'keychain'
    ? `your sign-in to ${left.server} (from an older tavya) is in a keychain this session cannot read; it moves in when tavya runs where the keychain is unlocked (or \`tavya login\` again)`
    : `your sign-in to ${left.server} (from an older tavya) moves in once ${left.server} can be reached`);
  for (const server of migrated?.plaintext ?? []) out.warn(`your sign-in to ${server} (from an older tavya) was renewed while moving it in, and the keychain `
    + 'refused the new token: it is in hosts.json, readable only by you, until it moves in');
  // A pasted console URL names its server; a workspace remembers its own.
  const refServer = args[0] && /^https?:\/\//.test(args[0]) ? parseRef(args[0]).server : undefined;
  const selectors = [flags.account ?? []].flat().map(String);
  const selector = command === 'relay' ? undefined : selectors.length > 1
    ? usage('--account names one account (only `tavya relay` takes several)') : selectors[0] ?? process.env.TAVYA_ACCOUNT ?? undefined;
  const bearer = flags.token ?? (process.env.TAVYA_TOKEN || process.env.KARMAX_TOKEN || undefined);
  if (bearer && selectors.length && command !== 'login' && command !== 'logout')
    usage(`${flags.token ? '--token' : process.env.TAVYA_TOKEN ? 'TAVYA_TOKEN' : 'KARMAX_TOKEN'} decides the account; drop --account`);
  // `--account` may name an account of another server (staging, self-hosted) when it names none of this one's.
  let server = resolveServer(flags.url ?? refServer ?? (workspace && !process.env.TAVYA_URL ? workspace.server : undefined), credentials);
  if (selector && !flags.url && !refServer && !matchAccounts(credentials.accounts(server), selector).length) {
    const elsewhere = credentials.servers().filter((other) => matchAccounts(credentials.accounts(other), selector).length);
    if (elsewhere.length === 1) server = elsewhere[0]!;
  }
  const accountCommand = ['login', 'logout', 'use', 'accounts', 'completion'].includes(command);
  const named = selector && !bearer && !accountCommand ? pickAccount(credentials.accounts(server), selector, server, { signedOutToo: true }) : undefined;
  // A workspace acts as the account it was cloned as: never quietly as another one when that one's sign-in ended or it was signed out here.
  const cloned = workspace?.account && !named && !bearer && !accountCommand && workspace.server === server ? workspace.account : undefined;
  if (cloned && !credentials.account(server, cloned))
    throw new CliError(`this workspace was cloned as an account (${cloned}) that is not signed in to ${server} here; sign in as it (\`tavya login\`), `
      + 'or say which account to use: --account', EXIT.auth);
  const accountId = named?.id ?? cloned;
  const announce = (account: Account, why?: string) => {
    const all = credentials.accounts(server);
    if (out.json || out.quiet || all.filter((a) => !a.signedOut).length < 2) return;
    process.stderr.write(`as ${accountName(account, all)}${why ? ` (${why})` : ''}\n`);
  };
  const plainApi = () => new Api(server, credentials, bearer, accountId, { pinned: Boolean(named), announce });
  // The first command on a terminal signs in, instead of failing with "run tavya login".
  const api = async () => {
    const client = plainApi();
    if (client.signedIn || !interactive() || bearer) return client;
    // Several accounts and none active: say which to use, never sign in yet another.
    if (!named && credentials.signedIn(server).length > 1) return client;
    process.stderr.write(named ? `${accountName(named, credentials.accounts(server))}’s sign-in to ${server} ended; sign in again.\n` : `Sign in to ${server} first.\n`);
    await login(server, output(true), { browser: flags.browser !== false, credentials, ...(named ? { account: named.id } : {}) });
    return plainApi();
  };

  try { return await dispatch(command, args, flags, out, { server, workspace, plainApi, api, passthrough, credentials, selector, selectors, bearer }); }
  catch (error) { out.progress.abort(); throw error; }
}

function usage(message: string): never { throw new CliError(message, EXIT.usage); }

/** Who an older tavya's sign-in is (it did not always record the id). */
/** How long moving an older CLI's sign-in in may take: under the 30 s after which an older CLI takes its lock as abandoned. */
const IDENTIFY_BUDGET_MS = 20_000;

/**
 * Who an older CLI's sign-in is (it did not record the id): asked of the server, renewing it once if its access
 * token expired. A renewed token is handed to `keep` before anything else is tried. Within IDENTIFY_BUDGET_MS.
 */
async function identify(server: string, credential: StoredCredential, keep: (renewed: StoredCredential) => Promise<void>)
  : Promise<{ user: AccountUser; credential: StoredCredential } | null | undefined> {
  const deadline = AbortSignal.timeout(IDENTIFY_BUDGET_MS);
  const ask = async (current: StoredCredential) => {
    const response = await fetch(new URL('/api/user/me', server), { signal: deadline,
      headers: { authorization: `Bearer ${current.accessToken}`, accept: 'application/json' } });
    if (response.status === 401) throw new HttpError(401, 'signed out');
    let user = response.ok ? await response.json().catch(() => undefined) as { id?: string; name?: string; email?: string } | undefined : undefined;
    // A server from before /api/user/me says who it is in its session.
    if (response.status === 404) {
      const session = await fetch(new URL('/api/session', server), { signal: deadline, headers: { authorization: `Bearer ${current.accessToken}`, accept: 'application/json' } });
      user = session.ok ? (await session.json().catch(() => ({})) as { user?: typeof user }).user : undefined;
    }
    return user?.id ? { user: { id: user.id, ...(user.name ? { name: user.name } : {}), ...(user.email ? { email: user.email } : {}) }, credential: current } : undefined;
  };
  try { return await ask(credential); } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 401 || !credential.refreshToken) return undefined;
  }
  // Its access token expired: renewed once (under the older CLI's lock, which the caller holds), then asked again.
  let response: Response;
  try {
    response = await fetch(new URL('/oauth/token', server), { method: 'POST', signal: deadline,
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credential.refreshToken, client_id: credential.clientId ?? CLI_CLIENT_ID }) });
  } catch { return undefined; }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (response.status === 400 || response.status === 401) return null;
  if (!response.ok || typeof body.access_token !== 'string') return undefined;
  const renewed = tokenCredential(body, credential.clientId ?? CLI_CLIENT_ID);
  await keep(renewed);
  return ask(renewed).catch(() => undefined);
}

/** Which of a task's agents a command means: `--agent`, or `--role` (its former name). */
export function agentFlag(flags: Record<string, any>): string | undefined {
  return flags.agent ?? flags.role;
}

async function dispatch(command: string, args: string[], flags: Record<string, any>, out: Output, context: { server: string;
  workspace: Workspace | undefined; plainApi: () => Api; api: () => Promise<Api>; passthrough: string[]; credentials: Credentials;
  selector?: string; selectors: string[]; bearer?: string }): Promise<number> {
  const { server, workspace, plainApi, api, passthrough, credentials } = context;
  /** The API for a command acting in this workspace: one that recorded no account (cloned by tavya ≤ 1.4) settles on the one that can see it, once. */
  const workspaceApi = async () => {
    const client = await api();
    const local = Workspace.require();
    if (!local.account && client.switchable && client.account) await workspaceManifest(client, local, command).catch(() => undefined);
    return client;
  };
  switch (command) {
    case 'login': await login(server, out, { ...(flags.name ? { name: flags.name } : {}), browser: flags.browser !== false, credentials,
      ...(context.selector ? { account: context.selector } : {}) }); return 0;
    case 'logout':
      if (flags.everywhere) await logoutEverywhere(await api(), out, { yes: Boolean(flags.yes) });
      else await logout(server, out, { ...(args[0] ?? context.selector ? { account: args[0] ?? context.selector } : {}), all: Boolean(flags.all) }, credentials);
      return 0;
    case 'use': await use(server, args[0] ?? context.selector, out, credentials); return 0;
    case 'accounts': case 'account': await accounts(out, { names: Boolean(flags.names), ...(flags.url ? { server } : {}) }, credentials); return 0;
    case 'completion': return completionCommand(args, flags, out);
    case 'whoami': await whoami(await api(), out); return 0;
    // `--role` names a role here (`--level`, its former name, still works).
    case 'token': case 'tokens': await token(await api(), args, out, { ...flags, level: flags.role ?? flags.level }); return 0;
    case 'personal': case 'mine': await personal(await api(), args, out, flags); return 0;
    // Installing signs the service in on its own: the person's sign-in is not needed for it.
    case 'relay': return relay({ server, store: credentials, api, ...(context.selectors.length ? { accounts: context.selectors } : {}),
      ...(context.bearer ? { bearer: context.bearer } : {}) }, args, out, flags);
    case 'clone':
      if (!args[0]) throw new CliError('usage: tavya clone <organization>/<project>[#<task>] [directory]', EXIT.usage);
      await clone(await api(), args[0], args[1], out, { resources: flags.resources !== false, secrets: flags.secrets !== false,
        gitViaTavya: Boolean(flags['git-via-tavya']) });
      return 0;
    case 'pull': await pull(await api(), Workspace.require(), out, { force: Boolean(flags.force), resources: flags.resources !== false, secrets: flags.secrets !== false }); return 0;
    case 'push': await push(await workspaceApi(), Workspace.require(), out, { overwrite: Boolean(flags.overwrite), git: flags.git !== false, resources: flags.resources !== false }); return 0;
    case 'status': case 'st': {
      const local = Workspace.require();
      const client = plainApi();
      await status(client.signedIn ? client : undefined, local, out);
      return 0;
    }
    case 'diff': await diff(Workspace.require(), out, args[0]); return 0;
    case 'run': {
      const local = Workspace.require();
      return run(await workspaceApi(), local, passthrough.length ? passthrough : args, out);
    }
    case 'env': await env(await workspaceApi(), Workspace.require(), out, flags.format ?? 'dotenv'); return 0;
    case 'setup': return setup(Workspace.require(), out);
    case 'secrets': case 'secret': {
      const client = flags.project?.[0] ? await api() : await workspaceApi();
      const projectId = flags.project?.[0] ? (await resolveTarget(client, flags.project[0])).project.id : Workspace.require().manifest.project.id;
      await secrets(client, projectId, args, out, flags, workspace);
      return 0;
    }
    case 'import': await importProject(await api(), args[0] ?? '.', out, flags); return 0;
    case 'add': await add(await workspaceApi(), Workspace.require(), [...args.map((value) => ({ value })),
      ...[flags.data ?? []].flat().map((value: string) => ({ value, as: 'data' as const })),
      ...[flags.secret ?? []].flat().map((value: string) => ({ value, as: 'secret' as const }))], out); return 0;
    case 'untrack': await untrack(await workspaceApi(), Workspace.require(), args, out, { yes: Boolean(flags.yes) }); return 0;
    case 'projects': case 'project': return projects(await api(), args, out, flags);
    case 'open': {
      const client = await api();
      const target: Target | undefined = args[0] ? await resolveTarget(client, args[0]) : workspace
        ? { project: workspace.manifest.project, ...(workspace.manifest.task ? { taskId: workspace.manifest.task.id,
          ...(workspace.manifest.task.number != null ? { taskNumber: workspace.manifest.task.number } : {}) } : {}) }
        : undefined;
      if (!target) throw new CliError('usage: tavya open [<organization>/<project>[#<task>]] (or run it in a workspace)', EXIT.usage);
      const url = target.taskId ? taskUrl(server, target, workspace?.manifest.organization)
        : projectUrl(server, target.project, target.organization ?? workspace?.manifest.organization);
      openUrl(url);
      out.result({ url }, url);
      return 0;
    }
    case 'task': case 'tasks': return task(await api(), args, out, { ...flags, project: flags.project?.[0] }, workspace);
    case 'todo': case 'todos': return todo(await api(), args, out, flags, workspace);
    case 'bookmark': case 'bookmarks': return bookmark(await api(), args, out, flags, workspace);
    case 'emit': return emit(await api(), args, out, { ...flags, project: flags.project?.[0] }, workspace);
    case 'attach': {
      const client = await api();
      if (flags.ticket) {
        if (!args[0]) throw new CliError('usage: tavya attach <task-id> --ticket <ticket>', EXIT.usage);
        return attach(server, args[0], { ticket: flags.ticket });
      }
      // A task id needs no lookup, unless which of several accounts can see it must be found first.
      const direct = args[0] && /^task[_-]/.test(args[0]) && !(client.switchable && credentials.accounts(server).length > 1);
      const taskId = direct ? args[0]! : (await resolveTask(client, args[0], workspace)).taskId;
      return attach(server, taskId, { token: await client.token() });
    }
    case 'fork': {
      const client = await api();
      await fork(client, (await resolveTask(client, args[0], workspace)).taskId, out, { role: agentFlag(flags), at: flags.at,
        draft: Boolean(flags.draft), attempt: Boolean(flags.attempt), prompt: flags['prompt-file'] ? fs.readFileSync(flags['prompt-file'], 'utf8') : flags.prompt });
      return 0;
    }
    case 'diagnose': {
      const client = await api();
      await diagnose(client, (await resolveTask(client, args[0], workspace)).taskId, out);
      return 0;
    }
    case 'exec': {
      const client = await api();
      const target = await resolveTask(client, args[0], workspace);
      return exec(client, target.taskId, passthrough, out, flags.cwd);
    }
    case 'preview': {
      const client = await api();
      const target = await resolveTask(client, args[0], workspace);
      await preview(client, target.taskId, out, flags.port);
      return 0;
    }
    case 'resume': {
      const client = await api();
      const target = await resolveTask(client, args[0], workspace);
      return resume(client, target, workspace?.manifest.task?.id === target.taskId ? workspace.workdir : process.cwd(), out,
        // `--fork` is `--copy`'s former name: it makes no task, so it is no fork (glossary).
        { ...(agentFlag(flags) ? { role: agentFlag(flags) } : {}), fork: Boolean(flags.copy || flags.fork), print: Boolean(flags.print) });
    }
    case 'api': return apiCommand(await api(), args, flags, out);
    case 'glossary': return glossary(server, args, out);
    case 'git-credential': return gitCredential(plainApi, args[0] ?? 'get');
    default: throw new CliError(`unknown command "${command}"\nRun \`tavya --help\`.`, EXIT.usage);
  }
}

async function resolveTarget(api: Api, ref: string) { return (await import('./refs.js')).resolveTarget(api, ref); }

async function apiCommand(api: Api, args: string[], flags: Record<string, any>, out: Output): Promise<number> {
  if (flags.list) {
    const platform = await api.get<Record<string, unknown>>('/api/platform');
    out.result(platform.api ?? platform, JSON.stringify(platform.api ?? platform, null, 2));
    return 0;
  }
  let [method, path] = args;
  if (method && !path && method.startsWith('/')) { path = method; method = 'GET'; }
  if (!method || !path) throw new CliError('usage: tavya api <METHOD> <path> [-d <json> | -d @file | -d @-]', EXIT.usage);
  if (!path.startsWith('/')) path = `/${path}`;
  if (!path.startsWith('/api/') && !path.startsWith('/oauth/')) path = `/api${path}`;
  let body: unknown;
  if (flags.data !== undefined) {
    const data = String([flags.data].flat().at(-1));
    const raw = data === '@-' ? await readStdin() : data.startsWith('@')
      ? (await import('node:fs')).readFileSync(data.slice(1), 'utf8') : data;
    try { body = JSON.parse(raw); } catch { throw new CliError('-d must be JSON', EXIT.usage); }
  }
  const result = await api.request(method.toUpperCase(), path, body);
  process.stdout.write(`${typeof result === 'string' ? result : JSON.stringify(result, null, 2)}\n`);
  return 0;
}

/**
 * A decision only the person takes in their browser (the server's `decide_in_browser`, #1816): the CLI's sign-in is a
 * token any program of theirs can read, so it never decides for them. Their browser opens where they decide it, unless
 * this runs where nobody watches (not a terminal, inside a task's world, CI); the link is printed either way.
 */
export function decideInBrowser(failure: CliError, open: (url: string) => void = openUrl): boolean {
  if (!(failure instanceof HttpError) || failure.body.code !== 'decide_in_browser' || typeof failure.body.url !== 'string') return false;
  const url = failure.body.url;
  const watched = interactive() && !process.env.KARMAX_TOKEN && !process.env.TAVYA_TOKEN;
  process.stderr.write(`${watched ? 'Opening' : 'Decide it at'} ${url}\n`);
  if (watched) open(url);
  return true;
}

export async function cli(argv = process.argv.slice(2)): Promise<never> {
  // Tab: answered from this computer alone, before anything else runs (no update check, no sign-in moves).
  if (argv[0] === '__complete') { process.stdout.write(completeCommand(argv.slice(1))); process.exit(0); }
  if (argv[0] === '__refresh-completion') {
    setTimeout(() => process.exit(0), REFRESH_BUDGET_MS + 1000).unref();
    await refreshCompletion(argv.slice(1)).catch(() => undefined);
    process.exit(0);
  }
  // A newer version this computer keeps (src/cli/self-update.ts) runs instead of this one.
  const delegated = delegate(VERSION, PACKAGING, argv);
  if (delegated) process.exit(await delegated);
  let update = updateCheckWanted(argv, interactive()) ? updateCheck(VERSION) : undefined;
  // A relay that keeps itself current says so itself (self-update.ts keepCurrent), not with an install command.
  if (update && longRunning(argv) && autoUpdates(PACKAGING)) update = undefined;
  if (update && longRunning(argv)) {
    // `tavya relay` runs for days: say so when it starts, and again if a newer one comes out while it runs.
    let told = '';
    const tell = (check: NonNullable<typeof update>) => void check.notice().then((notice) => {
      if (notice && notice !== told) { told = notice; process.stderr.write(`${notice}\n`); }
    }, () => undefined);
    tell(update);
    setInterval(() => tell(updateCheck(VERSION)), UPDATE_CHECK_EVERY_MS).unref();
    update = undefined;
  }
  let code: number;
  try { code = await main(argv); }
  catch (error) {
    const failure = error instanceof CliError ? error : new CliError((error as Error)?.stack ?? String(error));
    process.stderr.write(`tavya: ${failure.message}\n`);
    decideInBrowser(failure);
    code = failure.code;
  }
  const notice = await update?.notice().catch(() => undefined);
  if (notice) process.stderr.write(`${notice}\n`);
  process.exit(code);
}
