import { ValidationError } from '../platform/errors.js';

/**
 * A task's vault grants (`credentialGrants`, create_task's `credential_grants`)
 * are `use-credential:…` capabilities: `use-credential:item:<id>`, `:tag:<tag>`,
 * `:domain:<domain>` (or a wildcard such as `use-credential:*`). Callers name
 * vault items the way the vault names them, so the vault's own shorthands mean
 * the same: a bare vault item id (`vi_…`, what store_credential and
 * list_credentials return) and `item:`/`tag:`/`domain:` without the prefix.
 * Anything else is the caller's mistake, refused as a 400 that says what is
 * accepted — never a 500 (tavya-error 2d725ec70b00ea25).
 */

const PREFIX = 'use-credential:';

/** How a tool's schema describes the field. */
export const CREDENTIAL_GRANTS_TEXT = 'Vault credentials the task may use: a vault item id (vi_…, as store_credential and list_credentials return it), '
  + 'or use-credential:item:<id>, use-credential:tag:<tag> or use-credential:domain:<domain>.';

/** A vault item id: `newId('vi')` in src/autonomy/vault-items.ts. */
const VAULT_ITEM_ID = /^vi_[a-z0-9]+$/i;
const SCOPED = /^(item|tag|domain):\S+$/;

/** The capability `raw` names, or undefined when it names none. */
export function credentialGrant(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const grant = raw.trim();
  if (grant.startsWith(PREFIX)) return grant.length > PREFIX.length && !/\s/.test(grant) ? grant : undefined;
  if (VAULT_ITEM_ID.test(grant)) return `${PREFIX}item:${grant}`;
  if (SCOPED.test(grant)) return `${PREFIX}${grant}`;
  return undefined;
}

/** What a refused entry is told. */
export function credentialGrantError(raw: unknown, label = 'credentialGrants'): ValidationError {
  const shown = typeof raw === 'string' ? raw : JSON.stringify(raw);
  return new ValidationError(`${label} entries are vault item ids (vi_…) or use-credential:item:<id> / `
    + `use-credential:tag:<tag> / use-credential:domain:<domain> capabilities (got ${shown})`);
}

/** Every entry as its capability, deduplicated; refuses the first that names none. */
export function credentialGrants(raw: readonly unknown[], label?: string): string[];
export function credentialGrants(raw: readonly unknown[] | undefined, label?: string): string[] | undefined;
export function credentialGrants(raw: readonly unknown[] | undefined, label?: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const out: string[] = [];
  for (const entry of raw) {
    const grant = credentialGrant(entry);
    if (!grant) throw credentialGrantError(entry, label);
    if (!out.includes(grant)) out.push(grant);
  }
  return out;
}
