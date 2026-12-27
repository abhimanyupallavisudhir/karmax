import { describe, expect, it } from 'vitest';
import { credentialGrant, credentialGrants } from '../src/domain/credential-grants.js';
import { ValidationError } from '../src/platform/errors.js';

/** A task's vault grants, named as the vault names them (tavya-error 2d725ec70b00ea25). */
describe('credential grants', () => {
  it('keeps use-credential capabilities and reads the vault’s own names as them', () => {
    expect(credentialGrant('use-credential:item:vi_mxxx831ob5defa7e2e')).toBe('use-credential:item:vi_mxxx831ob5defa7e2e');
    expect(credentialGrant('use-credential:*')).toBe('use-credential:*');
    expect(credentialGrant('vi_mxxx831ob5defa7e2e')).toBe('use-credential:item:vi_mxxx831ob5defa7e2e');
    expect(credentialGrant(' vi_abc ')).toBe('use-credential:item:vi_abc');
    expect(credentialGrant('item:vi_abc')).toBe('use-credential:item:vi_abc');
    expect(credentialGrant('tag:billing')).toBe('use-credential:tag:billing');
    expect(credentialGrant('domain:stripe.com')).toBe('use-credential:domain:stripe.com');
  });

  it('names nothing for anything else', () => {
    for (const raw of ['stripe', 'task:create', 'use-credential:', 'use-credential:item:a b', 'vi_', 'tag:', 42, null, undefined, {}])
      expect(credentialGrant(raw)).toBeUndefined();
  });

  it('deduplicates, and refuses the first entry that names nothing as a 400', () => {
    expect(credentialGrants(['vi_a', 'use-credential:item:vi_a', 'tag:x'])).toEqual(['use-credential:item:vi_a', 'use-credential:tag:x']);
    expect(credentialGrants(undefined)).toBeUndefined();
    const refusal = (() => { try { credentialGrants(['vi_a', 'stripe']); } catch (error) { return error; } })();
    expect(refusal).toBeInstanceOf(ValidationError);
    expect((refusal as Error).message).toContain('(got stripe)');
  });
});
