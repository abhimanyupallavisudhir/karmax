// SS-5 (wiki reviews/2026-10-02-secret-storage): the access and refresh tokens a
// social sign-in (Google, GitHub, enterprise OIDC) leaves in the identity
// database are encrypted at rest, those stored before included, and the GitHub
// adoption hook still receives them in the clear.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { symmetricDecrypt } from 'better-auth/crypto';
import { IdentityService } from '../src/auth/identity.js';

const SECRET = 'identity-test-secret-0123456789abcdef0123456789';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function tokens(dbFile: string) {
  const db = new DatabaseSync(dbFile);
  try { return db.prepare('SELECT id, accessToken, refreshToken FROM account ORDER BY id').all() as Array<Record<string, string | null>>; }
  finally { db.close(); }
}

describe('social sign-in tokens at rest', () => {
  it('encrypts tokens stored before, once, and keeps them readable to Better Auth', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-oauth-tokens-'));
    dirs.push(dir);
    const dbFile = path.join(dir, 'auth.db');
    const first = await IdentityService.open(dbFile, { secret: SECRET });
    expect(first.auth.options.account?.encryptOAuthTokens).toBe(true);
    await first.close();

    // Rows as an earlier release wrote them: plaintext, including a token that
    // happens to look like hex (some identity providers issue such tokens).
    const db = new DatabaseSync(dbFile);
    // An earlier release had no migration marker either.
    db.exec('DROP TABLE karmax_identity_migrations');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('u1', 'Ada', 'ada@example.com', now, now);
    const insert = db.prepare('INSERT INTO account (id, accountId, providerId, userId, accessToken, refreshToken, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run('a1', '42', 'github', 'u1', 'ghu_plaintextAccessToken123', 'ghr_plaintextRefreshToken456', now, now);
    insert.run('a2', 'g-1', 'google', 'u1', 'ya29.plaintext-google-token', null, now, now);
    insert.run('a3', 'o-1', 'enterprise', 'u1', 'deadbeef00112233deadbeef00112233', null, now, now);
    insert.run('a4', 'u1', 'credential', 'u1', null, null, now, now);
    db.close();

    const second = await IdentityService.open(dbFile, { secret: SECRET });
    await second.close();
    const encrypted = tokens(dbFile);
    const plain = ['ghu_plaintextAccessToken123', 'ghr_plaintextRefreshToken456', 'ya29.plaintext-google-token', 'deadbeef00112233deadbeef00112233'];
    for (const value of plain) expect(JSON.stringify(encrypted)).not.toContain(value);
    const byId = Object.fromEntries(encrypted.map((row) => [row.id, row]));
    expect(await symmetricDecrypt({ key: SECRET, data: byId.a1!.accessToken! })).toBe('ghu_plaintextAccessToken123');
    expect(await symmetricDecrypt({ key: SECRET, data: byId.a1!.refreshToken! })).toBe('ghr_plaintextRefreshToken456');
    expect(await symmetricDecrypt({ key: SECRET, data: byId.a2!.accessToken! })).toBe('ya29.plaintext-google-token');
    expect(await symmetricDecrypt({ key: SECRET, data: byId.a3!.accessToken! })).toBe('deadbeef00112233deadbeef00112233');
    expect(byId.a2!.refreshToken).toBeNull();
    expect(byId.a4).toMatchObject({ accessToken: null, refreshToken: null });

    // A later start does not encrypt them again.
    const third = await IdentityService.open(dbFile, { secret: SECRET });
    await third.close();
    expect(tokens(dbFile)).toEqual(encrypted);
  });

  it('hands the GitHub adoption hook the token in the clear', async () => {
    const adopted: any[] = [];
    const identity = await IdentityService.open(':memory:', { secret: SECRET,
      github: { clientId: 'id', clientSecret: 'secret', app: true, onAuthorization: async (authorization) => { adopted.push(authorization); } } });
    try {
      const { symmetricEncrypt } = await import('better-auth/crypto');
      // As Better Auth stores and hands it to the hook once encryption is on.
      await identity.auth.options.databaseHooks.account.create.after({
        id: 'row', providerId: 'github', accountId: '42', userId: 'u1',
        accessToken: await symmetricEncrypt({ key: SECRET, data: 'ghu_clear' }),
        refreshToken: await symmetricEncrypt({ key: SECRET, data: 'ghr_clear' }),
      }, null);
      expect(adopted).toEqual([expect.objectContaining({ accessToken: 'ghu_clear', refreshToken: 'ghr_clear' })]);
    } finally { await identity.close(); }
  });
});
