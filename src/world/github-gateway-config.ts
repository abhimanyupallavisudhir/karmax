/**
 * What makes plain `git` in a cloud world reach GitHub through tavya's Git
 * gateway (src/gateway/github-git-gateway.ts, wiki features/github-gateway).
 *
 * The world's global Git configuration includes one file tavya rewrites at the
 * start of each agent turn:
 * - GitHub URLs of the organization's accounts (`https://github.com/<owner>/`,
 *   `git@github.com:<owner>/`, `ssh://…`) become `<tavya>/git/github/<owner>/`;
 *   any other account's repositories stay GitHub's own (public clones go direct);
 * - Git asks tavya's server for a password only, and the helper answers with the
 *   task's own `KARMAX_TOKEN`, read from the environment when Git asks. The file
 *   holds no secret, and the world no GitHub token at all.
 *
 * Trusted provisioning clones with `GIT_CONFIG_GLOBAL=/dev/null`
 * (provision-git.ts), so these rewrites never reach the broker's credentials.
 */
import type { World } from './types.js';

/** The path under tavya's address where the gateway serves GitHub's repositories. */
export const GATEWAY_GIT_PATH = '/git/github/';

/** Whether Git reaches `url` (as `git ls-remote --get-url` rewrote it) through tavya's gateway. */
export const throughGateway = (url: string): boolean => /^https?:\/\/[^/\s]+(?:\/[^\s]*)?\/git\/github\/[^/\s]+\/[^/\s]+$/.test(url.trim());

/** Sent by the Git of a copy import_task_branch made (git-broker.ts referenceCopy),
 * so a refusal of the gateway says how to rebuild it. Names the repository, never a secret. */
export const IMPORT_HEADER = 'X-Tavya-Import';

/** Where the world keeps it, under its $HOME. */
export const GITHUB_GATEWAY_CONFIG = '.config/tavya/github.gitconfig';

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** The configuration for a world whose tavya is at `base`, for GitHub `owners`. */
export function githubGatewayGitConfig(base: string, owners: string[]): string {
  const root = base.replace(/\/+$/, '');
  const unique = [...new Map(owners.filter((owner) => OWNER.test(owner)).flatMap((owner) =>
    [owner, owner.toLowerCase()].map((spelling) => [spelling, spelling] as const))).values()].sort();
  const helper = '!f() { test "$1" = get && test -n "$KARMAX_TOKEN" && printf \'username=tavya\\npassword=%s\\n\' "$KARMAX_TOKEN"; }; f';
  return [
    '# Written by tavya at each turn: Git reaches GitHub through tavya, which checks each push',
    '# against the task\'s authorization. No GitHub token is kept in this computer.',
    ...unique.flatMap((owner) => [
      `[url "${root}${GATEWAY_GIT_PATH}${owner}/"]`,
      ...[`https://github.com/${owner}/`, `git@github.com:${owner}/`, `ssh://git@github.com/${owner}/`,
        `ssh://git@ssh.github.com:443/${owner}/`].map((prefix) => `\tinsteadOf = ${prefix}`),
    ]),
    `[credential "${new URL(root).origin}"]`,
    '\thelper =',
    `\thelper = ${JSON.stringify(helper)}`,
    '',
  ].join('\n');
}

/** Write it into the world and include it from the world's global Git config, once. */
export async function installGithubGateway(world: Pick<World, 'exec'>, base: string, owners: string[]): Promise<void> {
  const script = [
    'set -e',
    'file="$HOME/$1"',
    'mkdir -p "$(dirname "$file")"',
    'printf "%s" "$2" > "$file.tmp" && mv -f "$file.tmp" "$file"',
    'git config --global --get-all include.path 2>/dev/null | grep -qxF "$file" || git config --global --add include.path "$file"',
  ].join('\n');
  const result = await world.exec('bash', ['-c', script, 'tavya-github-gateway', GITHUB_GATEWAY_CONFIG, githubGatewayGitConfig(base, owners)],
    { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(`could not configure Git for tavya's gateway: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
}
