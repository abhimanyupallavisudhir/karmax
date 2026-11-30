/**
 * What is said to someone whose task could only run on someone else's
 * personal login (wiki features/personal-logins): the same sentence when the
 * task is made (readiness) and while it waits. Pure: the workflow sandbox,
 * the gateway and activities share it.
 */

const NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', 'github-copilot': 'GitHub Copilot',
  kimi: 'Kimi', grok: 'Grok', anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', xai: 'xAI', moonshotai: 'Moonshot AI',
  openrouter: 'OpenRouter', groq: 'Groq', mistral: 'Mistral', deepseek: 'DeepSeek' };

/** How people know an account by its credential namespace ("Claude", "GitHub Copilot"). */
export function accountName(provider: string): string {
  return Object.hasOwn(NAMES, provider) ? NAMES[provider]! : provider;
}

/** "Add your own Claude account (Jane's is personal)". `names` are the owners'
 * (undefined: unknown). `nobody`: the turn acts for no person, so nobody can add their own. */
export function personalLoginText(need: { provider: string; personal?: string[]; nobody?: true }, names: Array<string | undefined> = []): string {
  const known = names.filter((name): name is string => !!name?.trim());
  const several = (need.personal?.length ?? 1) > 1;
  const whose = !known.length ? (several ? 'the ones here are' : 'the one here is')
    : `${known.map((name) => `${name}'s`).join(' and ')} ${several ? 'are' : 'is'}`;
  return need.nobody
    ? `Add an API key or a team plan: ${whose} personal, and this agent acts for no person (as Avatārs do)`
    : `Add your own ${accountName(need.provider)} account (${whose} personal)`;
}
