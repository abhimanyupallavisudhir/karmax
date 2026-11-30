import fs from 'node:fs';
import path from 'node:path';
import { ONE_PERSON_LOGINS, openCodeSubscription } from '../agent/provider-registry.js';

/**
 * Which plan a subscription login was signed in with, read from the credential
 * its official CLI stored (never from the network): whether one person's plan,
 * or one an organization buys for several people (wiki features/personal-logins).
 *
 * - Claude Code records `subscriptionType` beside its tokens (pro, max, team…).
 * - Codex's ID token names the ChatGPT plan (`chatgpt_plan_type`).
 * - GitHub Copilot's token says nothing about its plan: the person is asked.
 * - A login declared for one person only (`onePerson` on an OpenCode
 *   subscription, as SuperGrok's; `ONE_PERSON_LOGINS`) is, whatever it stores.
 *
 * A name in neither list is unknown, never guessed.
 */
export interface LoginPlan { name: string; shared: boolean }

const CLAUDE: Record<string, boolean> = { free: false, pro: false, max: false, ultra: false, team: true, enterprise: true };
const CHATGPT_INDIVIDUAL = new Set(['free', 'go', 'plus', 'pro', 'prolite']);
const CHATGPT_SHARED = /^(?:team|business|enterprise|edu|education|self_serve_business|enterprise_cbp)(?:_|$)/;

const plan = (name: string, shared: boolean | undefined): LoginPlan | undefined =>
  shared === undefined ? undefined : { name, shared };

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    if (!fs.lstatSync(file).isFile()) return undefined;
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

function claims(jwt: unknown): Record<string, unknown> | undefined {
  if (typeof jwt !== 'string') return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export function loginPlan(login: { provider: string; home: string | undefined; modelProvider?: string }): LoginPlan | undefined {
  const { provider, home } = login;
  const onePerson = provider === 'opencode' ? openCodeSubscription(login.modelProvider)?.onePerson
    : Object.hasOwn(ONE_PERSON_LOGINS, provider) ? ONE_PERSON_LOGINS[provider] : undefined;
  if (onePerson) return { name: onePerson, shared: false };
  if (!home) return undefined;
  if (provider === 'claude') {
    for (const file of [path.join(home, '.credentials.json'), path.join(home, '.claude', '.credentials.json')]) {
      const oauth = readJson(file)?.claudeAiOauth as { subscriptionType?: unknown } | undefined;
      if (typeof oauth?.subscriptionType !== 'string') continue;
      const name = oauth.subscriptionType.toLowerCase();
      return plan(name, Object.hasOwn(CLAUDE, name) ? CLAUDE[name] : undefined);
    }
    return undefined;
  }
  if (provider === 'codex') {
    const tokens = readJson(path.join(home, 'auth.json'))?.tokens as { id_token?: unknown } | undefined;
    const auth = claims(tokens?.id_token)?.['https://api.openai.com/auth'] as { chatgpt_plan_type?: unknown } | undefined;
    if (typeof auth?.chatgpt_plan_type !== 'string') return undefined;
    const name = auth.chatgpt_plan_type.toLowerCase();
    return plan(name, CHATGPT_INDIVIDUAL.has(name) ? false : CHATGPT_SHARED.test(name) ? true : undefined);
  }
  return undefined;
}
