/**
 * Shell completion (wiki features/tavya-cli § Completion). The bash, zsh and
 * fish scripts are a few lines each and list no words: on every Tab they ask
 * `tavya __complete`, which walks the command spec (src/cli/spec.ts) and
 * answers from this computer only — accounts from accounts.json, the
 * workspace's own manifest, and the completion cache (src/cli/completion-cache.ts)
 * for projects, tasks and secret names. It never waits on the network.
 *
 * The answer is one candidate per line (`value<TAB>description`), then one
 * line saying what the shell should add itself: `:files`, `:dirs`,
 * `:commands` or `:none` (bash gets the word to complete after a tab).
 */
import path from 'node:path';
import process from 'node:process';
import { selectorFor } from './api.js';
import { accountName, Credentials, DEFAULT_SERVER, fold, matchAccounts, normalizeServer, type Account } from './config.js';
import { readCache, refreshLater, type CompletionData, type RefreshKey } from './completion-cache.js';
import { slug } from './ref-syntax.js';
import { COMMANDS, commandFlags, findCommand, GLOBAL_FLAGS, SHELLS, type ArgSpec, type CommandSpec, type FlagSpec, type ValueKind } from './spec.js';
import { Workspace, type Manifest } from './workspace.js';

export interface Candidate { value: string; about?: string }
export type ShellAdds = 'files' | 'dirs' | 'commands' | 'none';
export interface Completion { candidates: Candidate[]; adds: ShellAdds;
  /** What the word being completed already holds before the candidates' own part (`--format=`). */
  lead?: string }

/** What the words before the one being completed say about where to look. */
export interface LineContext { account?: string; url?: string; project?: string }

/** Values only this computer knows, for a kind of value; the engine asks for them by kind. */
export type Provide = (kind: Exclude<ValueKind, readonly string[]>, context: LineContext, current: string) => Candidate[];

const NONE: Completion = { candidates: [], adds: 'none' };

/** A word naming a task (`12`, `#12`, `<org>/<project>#12`, a task id), as the commands read one. */
export const looksLikeTask = (word: string) => /^#?\d+$/.test(word) || /#\d+$/.test(word) || /^task_[A-Za-z0-9]+$/.test(word);

const visible = <T extends { hidden?: boolean }>(list: T[] = []) => list.filter((entry) => !entry.hidden);

/** Words naming commands: their names; an alias only when no name starts like the word. */
function commandCandidates(commands: CommandSpec[], current: string): Candidate[] {
  const shown = visible(commands);
  const named = shown.map((command) => ({ value: command.name, about: command.about }));
  if (!current || named.some((candidate) => candidate.value.startsWith(current))) return named;
  return shown.flatMap((command) => (command.aliases ?? []).filter((alias) => alias.startsWith(current)).map((alias) => ({ value: alias, about: command.about })));
}

function flagCandidates(flags: FlagSpec[], current: string, given: Map<string, string[]>): Candidate[] {
  const out: Candidate[] = [];
  for (const flag of visible(flags)) {
    if (given.has(flag.name) && !flag.multiple) continue;
    out.push({ value: `--${flag.name}`, about: flag.about });
    if (flag.negatable && current.startsWith('--no')) out.push({ value: `--no-${flag.name}`, about: flag.negated ?? `Not: ${flag.about}` });
  }
  return out;
}

/**
 * What Tab offers for the last of `words` (the words after `tavya`; the last
 * is the one being completed, '' after a space).
 */
export function complete(words: string[], provide: Provide, environment: { account?: string } = {}): Completion {
  const current = words.at(-1) ?? '';
  const path: CommandSpec[] = [];
  let positionals: string[] = [];
  let pending: FlagSpec | undefined;
  let passthrough: number | undefined;
  const given = new Map<string, string[]>();
  const top = () => path[0];
  // A flag by name as the command parses it (any of its subcommands'), else any command's (before the command).
  const lookup = (name: string): FlagSpec | undefined => {
    const own = commandFlags(top()).get(name);
    if (own) return own;
    if (top()) return undefined;
    return COMMANDS.flatMap((command) => command.flags ?? []).find((flag) => flag.name === name);
  };
  const lookupShort = (letter: string): FlagSpec | undefined => [...commandFlags(top()).values()].find((flag) => flag.short === letter);
  const note = (flag: FlagSpec | undefined, value: string) => { if (flag) given.set(flag.name, [...(given.get(flag.name) ?? []), value]); };

  for (const word of words.slice(0, -1)) {
    if (passthrough !== undefined) { passthrough++; continue; }
    if (pending) { note(pending, word); pending = undefined; continue; }
    if (word === '--') { passthrough = 0; continue; }
    if (word.startsWith('--') && word.length > 2) {
      const at = word.indexOf('=');
      const name = word.slice(2, at < 0 ? undefined : at);
      const flag = lookup(name) ?? (name.startsWith('no-') ? lookup(name.slice(3)) : undefined);
      if (flag?.value && at < 0) pending = flag;
      else note(flag, at < 0 ? '' : word.slice(at + 1));
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      for (let i = 1; i < word.length; i++) {
        const flag = lookupShort(word[i]!);
        if (!flag?.value) { note(flag, ''); continue; }
        if (i < word.length - 1) note(flag, word.slice(i + 1)); else pending = flag;
        break;
      }
      continue;
    }
    const node = path.at(-1);
    const sub = !node ? findCommand(word) : positionals.length ? undefined : findCommand(word, node.commands ?? []);
    if (sub) { path.push(sub); positionals = []; continue; }
    if (!node) return NONE; // not a command
    positionals.push(word);
  }

  const node = path.at(-1);
  const last = (name: string) => given.get(name)?.at(-1);
  const context: LineContext = {
    ...(last('account') ?? environment.account ? { account: last('account') ?? environment.account } : {}),
    ...(last('url') ? { url: last('url') } : {}), ...(last('project') ? { project: last('project') } : {}),
  };
  const values = (kind: ValueKind, word: string, lead = ''): Completion => {
    if (typeof kind !== 'string') return { candidates: kind.map((value) => ({ value: lead + value })), adds: 'none', lead };
    if (kind === 'text') return { ...NONE, lead };
    if (kind === 'file') return { candidates: [], adds: 'files', lead };
    if (kind === 'dir') return { candidates: [], adds: 'dirs', lead };
    if (kind === 'command') return { candidates: [], adds: 'commands', lead };
    if (kind === 'shell') return { candidates: SHELLS.map((value) => ({ value: lead + value })), adds: 'none', lead };
    return { candidates: provide(kind, context, word).map((candidate) => ({ ...candidate, value: lead + candidate.value })), adds: 'none', lead };
  };

  if (passthrough !== undefined) {
    const kind = top()?.passthrough;
    if (kind === 'command') return passthrough === 0 ? values('command', current) : values('file', current);
    return NONE;
  }
  if (pending) return values(pending.value!, current);
  if (current.startsWith('--') && current.includes('=')) {
    const at = current.indexOf('=');
    const flag = lookup(current.slice(2, at));
    return flag?.value ? values(flag.value, current.slice(at + 1), current.slice(0, at + 1)) : NONE;
  }
  if (current.startsWith('-')) {
    const scope = [...path].reverse().flatMap((command) => command.flags ?? []);
    return { candidates: flagCandidates([...scope, ...GLOBAL_FLAGS], current, given), adds: 'none' };
  }
  if (!node) return { candidates: commandCandidates(COMMANDS, current), adds: 'none' };
  const args = node.args ?? [];
  if (node.commands?.length && !positionals.length) {
    // `tavya todo 12` names a task where a subcommand may stand.
    if (args[0]?.value === 'task' && current && (/^[#\d]/.test(current) || current.includes('/'))) return values('task', current);
    return { candidates: commandCandidates(node.commands, current), adds: 'none' };
  }
  const arg = argAt(args, positionals);
  // A command line's first word is a command; what follows, its arguments.
  if (arg?.value === 'command' && positionals.length) return values('file', current);
  return arg ? values(arg.value, current) : NONE;
}

/** The argument the next word is: an optional one is skipped by a word that does not look like it. */
function argAt(args: ArgSpec[], positionals: string[]): ArgSpec | undefined {
  const fits = (arg: ArgSpec, word: string) => !arg.optional || arg.value !== 'task' || looksLikeTask(word);
  let i = 0;
  for (const word of positionals) {
    while (args[i] && !fits(args[i]!, word)) i++;
    if (!args[i]) return undefined;
    if (!args[i]!.rest) i++;
  }
  return args[i];
}

// ── What this computer knows ──

/** The server and account a line means, as `main` would choose them (all local). */
export function lineAccount(context: LineContext, credentials: Credentials, workspace: Workspace | undefined,
  env: NodeJS.ProcessEnv = process.env): { server: string; account?: Account } {
  const configured = context.url ?? env.TAVYA_URL ?? env.KARMAX_GATEWAY_URL;
  let server: string;
  try { server = normalizeServer(configured ?? (workspace ? workspace.server : undefined) ?? credentials.defaultServer() ?? DEFAULT_SERVER); }
  catch { server = DEFAULT_SERVER; }
  const selector = context.account;
  if (selector) {
    const here = matchAccounts(credentials.accounts(server), selector);
    if (here.length === 1) return { server, account: here[0]! };
    if (!context.url && !here.length) {
      const elsewhere = credentials.accounts().filter((account) => matchAccounts(credentials.accounts(account.server), selector).some((one) => one.id === account.id));
      if (elsewhere.length === 1) return { server: elsewhere[0]!.server, account: elsewhere[0]! };
    }
    return { server };
  }
  const cloned = workspace?.account && workspace.server === server ? credentials.account(server, workspace.account) : undefined;
  return { server, account: cloned ?? credentials.active(server) };
}

export interface LocalSources { credentials: Credentials; workspace: Workspace | undefined; env?: NodeJS.ProcessEnv;
  cache?: (server: string, account: string) => CompletionData;
  /** Ask for a background refresh of what was missing or old (default: start one). */
  refresh?: (server: string, account: string, keys: RefreshKey[]) => void }

/** The values `complete` asks for, from this computer: accounts, the workspace, and the completion cache. */
export function localProvide(sources: LocalSources): Provide {
  const { credentials, workspace } = sources;
  const env = sources.env ?? process.env;
  const read = sources.cache ?? ((server, account) => readCache(server, account));
  const refresh = sources.refresh ?? ((server, account, keys) => { refreshLater(server, account, keys); });
  const manifest: Manifest | undefined = workspace?.manifest;
  return (kind, context, current) => {
    if (kind === 'account') {
      const all = credentials.accounts();
      return all.map((account) => ({ value: selectorFor(account, credentials.accounts(account.server)),
        about: [accountName(account, credentials.accounts(account.server)), account.email && account.email !== account.name ? account.email : '',
          account.signedOut ? 'signed out' : '', credentials.servers().length > 1 ? new URL(account.server).host : ''].filter(Boolean).join(' · ') }));
    }
    if (kind === 'server') return credentials.servers().map((server) => ({ value: server }));
    if (kind === 'resource') return (manifest?.resources ?? []).map((resource) => ({ value: resource.name, about: resource.path }));
    if (kind === 'repository') return (manifest?.repositories ?? []).map((repository) => ({ value: repository.name }));
    const { server, account } = lineAccount(context, credentials, workspace, env);
    const data = account ? read(server, account.id) : { version: 1 as const };
    const wanted: RefreshKey[] = [];
    const organizations = data.organizations?.items ?? [];
    const projects = (data.projects?.items ?? []).map((project) => {
      const organization = organizations.find((org) => org.id === project.organizationId);
      return { ...project, ref: `${organization ? organization.slug ?? slug(organization.name) : project.organizationId ?? ''}/${slug(project.name)}` };
    });
    if (!data.projects) wanted.push('projects');
    // The project a line means: --project, else the workspace's.
    const named = context.project ? projects.find((project) => project.ref === context.project || project.id === context.project
      || fold(project.name) === fold(context.project!)) : undefined;
    const projectId = context.project ? named?.id : manifest?.project.id;
    const tasksOf = (id: string) => {
      const list = data.tasks?.[id];
      if (!list || Date.now() - list.at > 60_000) wanted.push(`tasks:${id}`);
      return list?.items ?? [];
    };
    const about = (task: { title: string; status?: string }) => `${task.title}${task.status === 'done' || task.status === 'cancelled' ? ` (${task.status})` : ''}`;
    let answer: Candidate[] = [];
    if (kind === 'organization') answer = organizations.map((org) => ({ value: org.slug ?? slug(org.name), about: org.name }));
    else if (kind === 'project') answer = projects.map((project) => ({ value: project.ref, about: project.name }));
    else if (kind === 'secret') {
      const names = new Set([...(projectId ? data.secrets?.[projectId]?.items ?? [] : []),
        ...(projectId === manifest?.project.id ? manifest?.secrets.map((secret) => secret.name) ?? [] : [])]);
      if (projectId && (!data.secrets?.[projectId] || Date.now() - data.secrets[projectId]!.at > 10 * 60_000)) wanted.push(`secrets:${projectId}`);
      answer = [...names].map((value) => ({ value }));
    } else if (kind === 'target' || kind === 'task') {
      const hash = current.indexOf('#');
      if (hash >= 0 || (kind === 'task' && (current.includes('/') || !projectId))) {
        // `<org>/<project>#<n>`: that project's tasks, else the recent tasks of every project kept.
        const ref = hash >= 0 ? current.slice(0, hash) : undefined;
        const chosen = ref !== undefined ? projects.filter((project) => project.ref === ref) : projects.filter((project) => data.tasks?.[project.id]);
        if (ref !== undefined && chosen[0]) tasksOf(chosen[0].id);
        answer = chosen.flatMap((project) => (data.tasks?.[project.id]?.items ?? []).map((task) => ({ value: `${project.ref}#${task.num}`, about: about(task) })));
        if (kind === 'target' && hash < 0) answer = [...projects.map((project) => ({ value: project.ref, about: project.name })), ...answer];
      } else if (kind === 'target') answer = projects.map((project) => ({ value: project.ref, about: project.name }));
      else answer = tasksOf(projectId!).map((task) => ({ value: String(task.num), about: about(task) }));
    }
    if (account && wanted.length) refresh(server, account.id, [...new Set(wanted)]);
    return answer;
  };
}

// ── The shells' side ──

/** bash's line split as the shell would (quotes, backslashes); the last word is '' after a space. */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = ''; let started = false; let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quote === "'") { if (char === "'") quote = undefined; else word += char; continue; }
    if (quote === '"') {
      if (char === '"') quote = undefined;
      else if (char === '\\' && i + 1 < line.length && '"\\$`'.includes(line[i + 1]!)) word += line[++i];
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; started = true; continue; }
    if (char === '\\' && i + 1 < line.length) { word += line[++i]; started = true; continue; }
    if (/\s/.test(char)) { if (started) { words.push(word); word = ''; started = false; } continue; }
    word += char; started = true;
  }
  words.push(word);
  return words;
}

/** A word as bash needs it typed (outside quotes). */
export function bashEscape(word: string): string {
  return word.replace(/[^A-Za-z0-9_./:@%+=,~^-]/g, (char) => `\\${char}`);
}

/**
 * The lines `tavya __complete` prints for a shell. bash gets candidates already
 * matched against the word, escaped, cut where bash's own word begins (after
 * `=` or `:` when those break words) and ended with a space unless more may
 * follow (bash 3.2 has no `compopt` to say so); several get their
 * descriptions in a column, as bash lists them.
 */
export function render(shell: string, result: Completion, current: string, options: { wordbreaks?: string; columns?: number } = {}): string[] {
  if (shell !== 'bash') {
    return [...result.candidates.map((candidate) => candidate.about ? `${candidate.value}\t${candidate.about.replace(/\s+/g, ' ')}` : candidate.value),
      `:${result.adds}`];
  }
  const breaks = [...(options.wordbreaks ?? '"\'><=;|&(:')].filter((char) => '=:@'.includes(char));
  const cut = Math.max(-1, ...breaks.map((char) => current.lastIndexOf(char))) + 1;
  const matching = result.candidates.filter((candidate) => candidate.value.startsWith(current));
  const lines: string[] = [];
  if (matching.length > 1 && matching.some((candidate) => candidate.about)) {
    const width = Math.max(...matching.map((candidate) => bashEscape(candidate.value.slice(cut)).length));
    const columns = Math.max(40, options.columns ?? 80);
    for (const candidate of matching) {
      const value = bashEscape(candidate.value.slice(cut));
      lines.push(candidate.about ? `${value.padEnd(width)}  (${candidate.about.replace(/\s+/g, ' ')})`.slice(0, columns - 2).trimEnd() : value);
    }
  } else {
    for (const candidate of matching) {
      const value = bashEscape(candidate.value.slice(cut));
      lines.push(/[/=]$/.test(value) ? value : `${value} `);
    }
  }
  return [...lines, result.adds === 'none' ? ':none' : `:${result.adds}\t${current.slice(cut)}`];
}

/**
 * `tavya __complete bash <line> [wordbreaks] [columns]` or
 * `tavya __complete zsh|fish <word>…` (the words after `tavya`, the last the
 * one being completed). Never fails: anything wrong offers nothing.
 */
export function completeCommand(args: string[], sources?: Partial<LocalSources>): string {
  const [shell = 'bash', ...rest] = args;
  try {
    let words: string[];
    let options: { wordbreaks?: string; columns?: number } = {};
    if (shell === 'bash') {
      const [line = '', wordbreaks, columns] = rest;
      words = shellWords(line).slice(1);
      options = { ...(wordbreaks !== undefined ? { wordbreaks } : {}), ...(columns ? { columns: Number(columns) || 80 } : {}) };
    } else words = rest.length ? rest : [''];
    const credentials = sources?.credentials ?? new Credentials();
    const workspace = sources && 'workspace' in sources ? sources.workspace : findWorkspace();
    const provide = localProvide({ credentials, workspace, ...sources });
    const env = sources?.env ?? process.env;
    const result = complete(words, provide, env.TAVYA_ACCOUNT ? { account: env.TAVYA_ACCOUNT } : {});
    return `${render(shell, result, words.at(-1) ?? '', options).join('\n')}\n`;
  } catch {
    return ':none\n';
  }
}

function findWorkspace(): Workspace | undefined {
  try { return Workspace.find(); } catch { return undefined; }
}

// ── The scripts ──

/** bash (3.2, as macOS has it, and later): no compopt, no bash-4 syntax. */
const BASH = `# tavya completion for bash. Turn it on: tavya completion --install
# (or add to ~/.bashrc: eval "$(tavya completion bash)")
_tavya() {
  local line word kind prefix
  COMPREPLY=()
  while IFS= read -r line; do
    case "$line" in
      :files*|:dirs*)
        kind=\${line%%$'\\t'*}; prefix=\${line#*$'\\t'}
        [ "$kind" = :dirs ] && kind=-d || kind=-f
        while IFS= read -r word; do
          if [ -d "$word" ]; then word="$word/"; else word="$word "; fi
          case "$word" in
            "~/"*) COMPREPLY[\${#COMPREPLY[@]}]="~/$(printf '%q' "\${word#\\~/}" | sed 's/\\\\ $/ /')" ;;
            *) COMPREPLY[\${#COMPREPLY[@]}]="$(printf '%q' "$word" | sed 's/\\\\ $/ /')" ;;
          esac
        done < <(compgen $kind -- "$prefix")
        ;;
      :commands*)
        prefix=\${line#*$'\\t'}
        while IFS= read -r word; do COMPREPLY[\${#COMPREPLY[@]}]="$word "; done < <(compgen -c -- "$prefix")
        ;;
      :*) ;;
      *) COMPREPLY[\${#COMPREPLY[@]}]="$line" ;;
    esac
  done < <(tavya __complete bash "\${COMP_LINE:0:$COMP_POINT}" "$COMP_WORDBREAKS" "\${COLUMNS:-80}" 2>/dev/null)
  return 0
}
complete -o nospace -F _tavya tavya
`;

/** zsh: sourced or eval'd (it loads compinit when nothing has yet), or as a file \`_tavya\` in $fpath. */
const ZSH = `#compdef tavya
# tavya completion for zsh. Turn it on: tavya completion --install
# (or add to ~/.zshrc: eval "$(tavya completion zsh)")
_tavya() {
  local -a lines items
  local line next=none
  lines=("\${(@f)$(tavya __complete zsh "\${(@Q)words[2,CURRENT]}" 2>/dev/null)}")
  for line in "\${lines[@]}"; do
    case $line in
      :*) next=\${line#:} ;;
      *$'\\t'*) items+=("\${\${line%%$'\\t'*}//:/\\\\:}:\${line#*$'\\t'}") ;;
      ?*) items+=("\${line//:/\\\\:}") ;;
    esac
  done
  case $next in
    files) [[ $PREFIX == -*=* ]] && compset -P '*='; _files ;;
    dirs) [[ $PREFIX == -*=* ]] && compset -P '*='; _files -/ ;;
    commands) _command_names -e ;;
    *) (( \${#items} )) && _describe -t tavya tavya items ;;
  esac
}
if [ "\${funcstack[1]}" = _tavya ]; then
  _tavya "$@"
else
  (( \${+functions[compdef]} )) || { autoload -Uz compinit && compinit -i }
  compdef _tavya tavya
fi
`;

/** fish: ~/.config/fish/completions/tavya.fish (fish loads it on the first Tab after \`tavya\`). */
const FISH = `# tavya completion for fish. Turn it on: tavya completion --install
function __tavya_complete
    set -l words (commandline -opc)
    set -l current (commandline -ct)
    set -e words[1]
    # --flag=path: the path after the =, the flag kept in front.
    set -l lead (string match -r -- '^-[^=]*=' $current)
    set -l path (string replace -r -- '^-[^=]*=' '' $current)
    for line in (tavya __complete fish $words $current 2>/dev/null)
        switch $line
            case ':files'
                printf "$lead%s\n" (__fish_complete_path $path)
            case ':dirs'
                printf "$lead%s\n" (__fish_complete_directories $path)
            case ':commands'
                __fish_complete_command
            case ':*'
            case '*'
                printf '%s\\n' $line
        end
    end
end
complete -c tavya -f -a '(__tavya_complete)'
`;

export const SCRIPTS: Record<string, string> = { bash: BASH, zsh: ZSH, fish: FISH };

export function scriptFor(shell: string): string | undefined { return SCRIPTS[shell]; }

/** Where a shell's name is the program's (`/bin/zsh`, `-zsh`, `zsh.exe`). */
export function shellName(program: string | undefined): string | undefined {
  const base = path.basename(program ?? '').replace(/^-/, '').replace(/\.exe$/, '');
  return (SHELLS as readonly string[]).includes(base) ? base : undefined;
}
