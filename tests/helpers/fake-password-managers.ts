import crypto from 'node:crypto';
import type { BitwardenSecretsSdk, ManagerSdks, OnePasswordReferenceSdk } from '../../src/autonomy/password-managers.js';

/**
 * Stand-ins for the official 1Password SDK client and the Bitwarden Secrets
 * Manager SDK client, shaped as password-managers.ts uses them: tokens that
 * work until revoked, and a count of every read that returned a value, so a
 * test can tell a value was fetched at use (and not kept from an earlier read).
 */
/** A generated-looking value, made at run time: no literal in the repository
 * looks like a real token (GitHub push protection reads every commit). */
export const generated = (prefix: string, bytes = 18) => `${prefix}${crypto.randomBytes(bytes).toString('base64url').replace(/[-_]/g, 'x')}Z9q`;
// Shaped as the real ones are (1Password `ops_…`; Bitwarden `0.<id>.<secret>:<key>`), assembled here.
export const ONE_PASSWORD_TOKEN = generated(['ops', ''].join('_'), 24);
export const BITWARDEN_TOKEN = ['0', crypto.randomUUID(), `${generated('', 15)}:${crypto.randomBytes(16).toString('base64')}`].join('.');
export const BITWARDEN_ORG = '2b0f6a47-6d30-4e44-8e5a-b0f00000a001';
export const BITWARDEN_SECRET_ID = 'a1b2c3d4-0000-4000-8000-00000000b001';

export function fakeManagers() {
  const values = {
    githubPassword: generated('pw-'),
    stripeKey: generated('stripe-key-'),
    otpSeed: 'JBSWY3DPEHPK3PXP',
    openaiKey: generated('openai-key-'),
  };
  const revoked = new Set<string>();
  let unreachable = false;
  /** While set, signing in never answers (a hung login). */
  let hang = false;
  /** A failure of no known kind, whose message the SDK made up. */
  let odd: string | undefined;
  const reads: string[] = [];
  const guard = (token: string) => {
    if (odd) throw new Error(odd);
    if (unreachable) throw new Error('fetch failed: getaddrinfo ENOTFOUND my.1password.com');
    if (revoked.has(token)) throw new Error('error initializing client: Validation: (failed to session.Init), Server: (Unauthorized): service account token revoked');
  };
  const items = () => [
    { id: 'item-github', title: 'GitHub', category: 'Login', vaultId: 'vault-shared', state: 'active', tags: [],
      websites: [{ url: 'https://github.com/login', label: 'website', autofillBehavior: 'AnywhereOnWebsite' }],
      fields: [
        { id: 'username', title: 'username', fieldType: 'Text', value: 'abhi' },
        { id: 'password', title: 'password', fieldType: 'Concealed', value: values.githubPassword },
        { id: 'TOTP_1', title: 'one-time password', fieldType: 'Totp', value: `otpauth://totp/GitHub:abhi?secret=${values.otpSeed}&issuer=GitHub` },
      ], notes: '' },
    { id: 'item-stripe', title: 'Stripe live key', category: 'ApiCredentials', vaultId: 'vault-shared', state: 'active', tags: [], websites: [],
      fields: [{ id: 'credential', title: 'credential', fieldType: 'Concealed', value: values.stripeKey }], notes: '' },
  ];
  const onePassword = (token: string): OnePasswordReferenceSdk => {
    if (token !== ONE_PASSWORD_TOKEN && !revoked.has(token)) throw new Error('invalid service account token');
    guard(token);
    return {
      vaults: { list: async () => { guard(token); return [{ id: 'vault-shared', title: 'Shared with tavya' }]; } },
      items: {
        // The SDK's list returns overviews: no fields, no values.
        list: async (vaultId) => { guard(token); return vaultId === 'vault-shared' ? items().map(({ fields: _fields, notes: _notes, ...overview }) => overview) : []; },
        get: async (vaultId, itemId) => {
          guard(token);
          const item = items().find((candidate) => candidate.vaultId === vaultId && candidate.id === itemId);
          if (!item) throw new Error(`item ${itemId} not found`);
          reads.push(`1password:${itemId}`);
          return item;
        },
      },
      secrets: { resolve: async (reference) => {
        guard(token);
        const match = /^op:\/\/([^/]+)\/([^/]+)\/([^?]+)$/.exec(reference);
        const item = items().find((candidate) => candidate.id === match?.[2] || candidate.title === match?.[2]);
        const field = item?.fields.find((candidate) => candidate.id === match?.[3] || candidate.title === match?.[3]);
        if (!field) throw new Error(`error resolving secret reference: no item matched "${reference}" (not found)`);
        reads.push(`1password:${reference}`);
        return field.value;
      } },
    };
  };
  const bitwarden = (token: string): BitwardenSecretsSdk => {
    if (token !== BITWARDEN_TOKEN) throw new Error('Access token is not in a valid format');
    const check = () => { if (unreachable) throw new Error('error sending request: connection refused'); if (revoked.has(token)) throw new Error('400 Bad Request: {"error":"invalid_client"}'); };
    check();
    const secret = () => ({ id: BITWARDEN_SECRET_ID, key: 'OPENAI_API_KEY', value: values.openaiKey, note: 'the team key',
      organizationId: BITWARDEN_ORG, projectId: 'project-ai' });
    return {
      secrets: {
        get: async (id) => { check(); if (id !== BITWARDEN_SECRET_ID) throw new Error('404 Not Found'); reads.push(`bitwarden:${id}`); return secret(); },
        list: async (organizationId) => { check(); if (organizationId !== BITWARDEN_ORG) throw new Error('404 Not Found');
          return { data: [{ id: BITWARDEN_SECRET_ID, key: 'OPENAI_API_KEY', organizationId }] }; },
      },
      projects: { list: async () => ({ data: [{ id: 'project-ai', name: 'AI keys' }] }) },
    };
  };
  const sdks: Partial<ManagerSdks> = {
    onePassword: (token) => hang ? new Promise<never>(() => {}) : Promise.resolve().then(() => onePassword(token)),
    bitwarden: async (token) => bitwarden(token),
  };
  return {
    sdks, values, reads,
    revoke: (token: string) => { revoked.add(token); },
    restore: (token: string) => { revoked.delete(token); },
    setHang: (hung: boolean) => { hang = hung; },
    failOddly: (message: string | undefined) => { odd = message; },
    setUnreachable: (down: boolean) => { unreachable = down; },
  };
}
