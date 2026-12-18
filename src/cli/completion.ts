import { CliError, EXIT, type Output } from './util.js';

/** The commands completion offers (aliases left out). */
const COMMANDS = ['accounts', 'add', 'api', 'attach', 'bookmark', 'clone', 'completion', 'diagnose', 'diff', 'emit', 'env', 'exec', 'fork',
  'git-credential', 'glossary', 'import', 'login', 'logout', 'open', 'personal', 'preview', 'projects', 'pull', 'push', 'relay', 'resume',
  'run', 'secrets', 'setup', 'status', 'task', 'todo', 'token', 'untrack', 'use', 'whoami'];

/**
 * `tavya completion bash|zsh|fish`: commands, and the accounts signed in here
 * after `use`, `logout` and `--account` (from `tavya accounts --names`: local,
 * no network).
 */
export function completion(shell: string | undefined, out: Output): number {
  const commands = COMMANDS.join(' ');
  const scripts: Record<string, string> = {
    bash: `_tavya() {
  local cur prev; cur="\${COMP_WORDS[COMP_CWORD]}"; prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [ "$prev" = "--account" ] || { [ "$COMP_CWORD" = 2 ] && { [ "$prev" = "use" ] || [ "$prev" = "logout" ]; }; }; then
    COMPREPLY=($(compgen -W "$(tavya accounts --names 2>/dev/null)" -- "$cur")); return
  fi
  [ "$COMP_CWORD" = 1 ] && COMPREPLY=($(compgen -W "${commands}" -- "$cur"))
}
complete -o default -F _tavya tavya
`,
    zsh: `#compdef tavya
_tavya() {
  if [[ \${words[CURRENT-1]} == --account || ( CURRENT == 3 && ( \${words[2]} == use || \${words[2]} == logout ) ) ]]; then
    compadd -- \${(f)"$(tavya accounts --names 2>/dev/null)"}; return
  fi
  (( CURRENT == 2 )) && compadd -- ${commands}
}
compdef _tavya tavya
`,
    fish: `complete -c tavya -f -n '__fish_use_subcommand' -a '${commands}'
complete -c tavya -f -n '__fish_seen_subcommand_from use logout' -a '(tavya accounts --names 2>/dev/null)'
complete -c tavya -f -l account -r -a '(tavya accounts --names 2>/dev/null)'
`,
  };
  const script = shell ? scripts[shell] : undefined;
  if (!script) throw new CliError('usage: tavya completion bash|zsh|fish (e.g. `tavya completion bash >> ~/.bashrc`)', EXIT.usage);
  out.result({ shell, script }, script.trimEnd());
  return 0;
}
