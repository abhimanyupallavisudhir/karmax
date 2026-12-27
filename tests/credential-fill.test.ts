import { describe, expect, it } from 'vitest';
import { credentialFill, credentialWants, filledItem } from '../src/domain/credential-fill.js';

/** What a filled-in credential request card asks for, and the vault item an answer becomes (src/domain/credential-fill.ts). */
describe('credential fill', () => {
  it('reads what the agent asks for, in either spelling, and refuses what no card can ask', () => {
    expect(credentialWants(undefined)).toBeUndefined();
    expect(credentialWants({ type: 'env', label: ' Google ', env_names: ['A', 'B', 'A'] })).toEqual({ type: 'env', label: 'Google', envNames: ['A', 'B'] });
    expect(credentialWants({ type: 'api-key', envVar: 'OPENAI_API_KEY' })).toEqual({ type: 'api-key', envVar: 'OPENAI_API_KEY' });
    expect(() => credentialWants({ type: 'passkey' })).toThrow(/item.type/);
    expect(() => credentialWants({ type: 'login', env_var: 'X' })).toThrow(/api-key or ssh-key/);
    expect(() => credentialWants({ type: 'api-key', env_names: ['X'] })).toThrow(/env bag/);
    expect(() => credentialWants({ type: 'env', env_names: ['1BAD'] })).toThrow(/not a variable name/);
    expect(() => credentialWants('login')).toThrow(/object/);
  });

  it('a card only for an open request of an item the vault lacks', () => {
    const open = { status: 'pending', domain: 'github.com' };
    expect(credentialFill(open)).toEqual({ label: 'github.com', domains: ['github.com'] });
    expect(credentialFill({ ...open, name: 'R2' })).toMatchObject({ label: 'R2' });
    expect(credentialFill({ ...open, wants: { type: 'login', label: 'GitHub bot' } })).toEqual({ type: 'login', label: 'GitHub bot', domains: ['github.com'] });
    for (const closed of [{ status: 'granted' }, { itemId: 'vi_1' }, { ownerUserId: 'u' }, { kind: 'reset' as const }])
      expect(credentialFill({ ...open, ...closed })).toBeUndefined();
  });

  it('turns each kind of answer into its item', () => {
    const fill = (type?: any, extra = {}) => ({ ...(type ? { type } : {}), label: 'Site', domains: ['site.com'], ...extra });
    expect(filledItem(fill('login'), { username: ' me ', secret: 'pw' })).toEqual({ type: 'login', label: 'Site', domains: ['site.com'], username: 'me', secrets: { password: 'pw' } });
    expect(filledItem(fill('api-key', { envVar: 'SITE_KEY' }), { secret: ' k \n', label: 'Renamed' }))
      .toEqual({ type: 'api-key', label: 'Renamed', domains: ['site.com'], envVar: 'SITE_KEY', secrets: { secret: 'k' } });
    expect(filledItem(fill('ssh-key'), { secret: '-----BEGIN KEY-----\nabc\n' }).secrets.privateKey).toBe('-----BEGIN KEY-----\nabc\n');
    expect(filledItem(fill('env', { envNames: ['A', 'B'] }), { env: { A: 'x y', B: "it's" } }).secrets.env).toBe(`A='x y'\nB="it's"\n`);
    expect(filledItem(fill('env'), { secret: 'A=1\n# note\nB = "two"' }).secrets.env).toBe('A=1\nB=two\n');
    // The person picks when the agent did not; the agent's choice stands when it did.
    expect(filledItem(fill(), { type: 'api-key', secret: 'k' }).type).toBe('api-key');
    expect(filledItem(fill('login'), { type: 'api-key', secret: 'k' }).type).toBe('login');
    expect(filledItem(fill(), { type: 'api-key', secret: 'k', domains: 'a.com, B.com a.com' }).domains).toEqual(['a.com', 'b.com']);
  });

  it('says what is missing', () => {
    const fill = (type?: any, extra = {}) => ({ ...(type ? { type } : {}), label: 'Site', domains: [], ...extra });
    expect(() => filledItem(fill(), { secret: 'k' })).toThrow('choose what it is');
    expect(() => filledItem(fill('login'), { username: 'me' })).toThrow('enter the password');
    expect(() => filledItem(fill('api-key'), { secret: '  ' })).toThrow('enter the key');
    expect(() => filledItem(fill('env', { envNames: ['A', 'B'] }), { env: { A: '1' } })).toThrow('enter B');
    expect(() => filledItem(fill('env'), { secret: 'just text' })).toThrow('NAME=value');
    expect(() => filledItem(fill('api-key'), { secret: 'k', envVar: 'no good' })).toThrow('not a variable name');
  });
});
