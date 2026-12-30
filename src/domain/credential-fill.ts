/**
 * Filling in a credential request for an item the vault lacks (wiki
 * features/credential-fill): what the agent says it needs (request_credential's
 * `item`), the fields its card asks for, and the vault item a person's answer
 * becomes. Saving one creates the item and grants the request in one step
 * (POST /api/vault/requests/:id/resolve with `item`), so a person never has to
 * work out an item's type, domain and label from the agent's prose.
 *
 * Pure: no Node imports (the gateway, the platform and tests share it). The
 * console draws the card from `credentialFill` and sends back `FillAnswer`.
 */
import { parseDotenv, renderDotenv } from './dotenv.js';

/** The kinds of item a card can ask for: what a person can type in. */
export type FillType = 'login' | 'api-key' | 'env' | 'ssh-key';
export const FILL_TYPES: readonly FillType[] = ['login', 'api-key', 'env', 'ssh-key'];

/** What the agent says it needs, kept on the request. */
export interface CredentialWants {
  type: FillType;
  /** The item's name in the vault, e.g. "Google OAuth client". */
  label?: string;
  /** api-key / ssh-key: the environment variable it is given to agents under. */
  envVar?: string;
  /** env: the variables the bag holds, one field each on the card. */
  envNames?: string[];
}

/** The card's fields for one open request: prefilled, each editable but the type when the agent chose it. */
export interface CredentialFill {
  /** Absent: the agent did not say, so the person picks. */
  type?: FillType;
  label: string;
  domains: string[];
  envVar?: string;
  envNames?: string[];
}

/** What a person sends back (secrets travel only here, into the vault). */
export interface FillAnswer {
  type?: string;
  label?: string;
  domains?: string[] | string;
  username?: string;
  envVar?: string;
  /** login: password; api-key: secret; ssh-key: privateKey; env (no names): the bag's NAME=value lines. */
  secret?: string;
  /** env with names: each variable's value. */
  env?: Record<string, string>;
}

/** The vault item an answer becomes (VaultItems.save's arguments). */
export interface FilledItem {
  type: FillType;
  label: string;
  domains: string[];
  username?: string;
  envVar?: string;
  secrets: { password?: string; secret?: string; privateKey?: string; env?: string };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_NAMES = 20;
const MAX_LABEL = 120;
const MAX_SECRET = 32_768;

/** A request the agent can fix: its words are said back to it (and to a person, for an answer). */
export class CredentialFillError extends Error {
  code = 'invalid_request';
  status = 400;
}

const text = (value: unknown, max = MAX_LABEL) => typeof value === 'string' ? value.trim().slice(0, max) : '';

/** request_credential's `item`, checked: undefined when absent; an error the agent reads when malformed. */
export function credentialWants(raw: unknown): CredentialWants | undefined {
  if (raw == null || raw === '') return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new CredentialFillError('item must be an object: {type, label?, env_var?, env_names?}');
  const given = raw as Record<string, unknown>;
  const type = String(given.type ?? '') as FillType;
  if (!FILL_TYPES.includes(type)) throw new CredentialFillError(`item.type must be one of ${FILL_TYPES.join(', ')}`);
  const label = text(given.label);
  const envVar = text(given.envVar ?? given.env_var, 100);
  if (envVar && !ENV_NAME.test(envVar)) throw new CredentialFillError(`item.env_var "${envVar}" is not a variable name`);
  if (envVar && type !== 'api-key' && type !== 'ssh-key') throw new CredentialFillError('item.env_var is for an api-key or ssh-key; an env bag lists env_names');
  const rawNames = given.envNames ?? given.env_names;
  if (rawNames != null && !Array.isArray(rawNames)) throw new CredentialFillError('item.env_names must be a list of variable names');
  const names = [...new Set((rawNames as unknown[] | undefined ?? []).map((name) => text(name, 100)).filter(Boolean))];
  if (names.length && type !== 'env') throw new CredentialFillError('item.env_names is for an env bag (type "env")');
  if (names.length > MAX_ENV_NAMES) throw new CredentialFillError(`item.env_names: at most ${MAX_ENV_NAMES}`);
  const bad = names.find((name) => !ENV_NAME.test(name));
  if (bad) throw new CredentialFillError(`item.env_names: "${bad}" is not a variable name`);
  return { type, ...(label ? { label } : {}), ...(envVar ? { envVar } : {}), ...(names.length ? { envNames: names } : {}) };
}

/** The request fields `credentialFill` reads (CredentialAccessRequest's). */
export interface FillableRequest {
  status: string; itemId?: string; ownerUserId?: string; kind?: 'access' | 'reset' | 'site';
  domain?: string; name?: string; wants?: CredentialWants;
}

/** The card for a request still open for an item the vault lacks; undefined for any other. */
export function credentialFill(request: FillableRequest): CredentialFill | undefined {
  if (request.status !== 'pending' || request.itemId || request.ownerUserId || request.kind === 'reset') return undefined;
  const wants = request.wants;
  const domain = request.domain?.trim();
  return {
    ...(wants?.type ? { type: wants.type } : {}),
    label: wants?.label || request.name || domain || 'Credential',
    domains: domain ? [domain] : [],
    ...(wants?.envVar ? { envVar: wants.envVar } : {}),
    ...(wants?.envNames?.length ? { envNames: wants.envNames } : {}),
  };
}

/**
 * A person's answer → the item to save, or a CredentialFillError saying what is
 * missing. The type the agent chose is kept (the card does not offer another);
 * the variables it named must all be given.
 */
export function filledItem(fill: CredentialFill, answer: FillAnswer): FilledItem {
  const type = (fill.type ?? (FILL_TYPES.includes(answer.type as FillType) ? answer.type : undefined)) as FillType | undefined;
  if (!type) throw new CredentialFillError(`choose what it is: ${FILL_TYPES.join(', ')}`);
  const label = text(answer.label) || fill.label;
  const domainList = Array.isArray(answer.domains) ? answer.domains : typeof answer.domains === 'string' ? answer.domains.split(/[,\s]+/) : fill.domains;
  const domains = [...new Set(domainList.map((domain) => text(String(domain), 253).toLowerCase()).filter(Boolean))];
  const secret = typeof answer.secret === 'string' ? answer.secret : '';
  if (secret.length > MAX_SECRET) throw new CredentialFillError('that secret is too long');
  const required = (value: string, what: string) => { if (!value.trim()) throw new CredentialFillError(`enter the ${what}`); return value; };
  switch (type) {
    case 'login': {
      const username = text(answer.username, 200);
      return { type, label, domains, ...(username ? { username } : {}), secrets: { password: required(secret, 'password') } };
    }
    case 'api-key': {
      const envVar = text(answer.envVar, 100) || fill.envVar;
      if (envVar && !ENV_NAME.test(envVar)) throw new CredentialFillError(`"${envVar}" is not a variable name`);
      return { type, label, domains, ...(envVar ? { envVar } : {}), secrets: { secret: required(secret, 'key').trim() } };
    }
    case 'ssh-key': {
      const envVar = text(answer.envVar, 100) || fill.envVar;
      if (envVar && !ENV_NAME.test(envVar)) throw new CredentialFillError(`"${envVar}" is not a variable name`);
      return { type, label, domains, ...(envVar ? { envVar } : {}), secrets: { privateKey: required(secret, 'private key') } };
    }
    case 'env': {
      if (fill.envNames?.length) {
        const given = answer.env && typeof answer.env === 'object' ? answer.env : {};
        const values = fill.envNames.map((name) => ({ name, value: typeof given[name] === 'string' ? given[name]! : '' }));
        const missing = values.filter(({ value }) => !value.trim()).map(({ name }) => name);
        if (missing.length) throw new CredentialFillError(`enter ${missing.join(', ')}`);
        if (values.some(({ value }) => value.length > MAX_SECRET)) throw new CredentialFillError('a value is too long');
        return { type, label, domains, secrets: { env: renderDotenv(values.map(({ name, value }) => ({ name, value: value.trim() }))) } };
      }
      const values = parseDotenv(secret);
      if (!values.length) throw new CredentialFillError('enter NAME=value lines');
      return { type, label, domains, secrets: { env: renderDotenv(values) } };
    }
  }
}
