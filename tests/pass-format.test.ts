import { describe, expect, it } from 'vitest';
import { passSecrets, updatePassSecret, createPassBody, createPassItem, parsePassItem } from '../src/autonomy/pass-format.js';

const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const uri = `otpauth://totp/example?secret=${seed}`;
const next = `otpauth://totp/example?secret=JBSWY3DPEHPK3PXP`;

describe('pass and gopass formats', () => {
  it('recognizes standalone tokens without exposing them as passwords', () => {
    expect(passSecrets(uri)).toEqual({ totp: uri, note: '' });
    expect(passSecrets(`${uri}\r\nkeep\r\n`)).toEqual({ totp: uri, note: 'keep\r\n' });
  });
  it('recognizes appended tokens and preserves notes verbatim', () => {
    expect(updatePassSecret(`pw\n${uri}\n`, 'totp', next)).toBe(`pw\n${next}\n`);
    // The username line is the login's username (parsePassItem), not part of its note.
    expect(passSecrets(`pw\nusername: alice\n${uri}\n`)).toEqual({ password: 'pw', totp: uri, note: `${uri}\n` });
  });
  it('reads gopass YAML TOTP and preserves unrelated structured fields', () => {
    const body = `pw\n---\n# keep comment\ntotp: ${seed}\nusername: alice\nextra:\n  nested: true\n`;
    expect(passSecrets(body).totp).toBe(seed);
    const updated = updatePassSecret(body, 'totp', next);
    expect(passSecrets(updated).totp).toBe(next);
    // Moved to a bare line before the `---`, where pass-otp reads it too.
    expect(updated.split('\n').slice(0, 3)).toEqual(['pw', next, '---']);
    expect(updated).not.toContain('totp:');
    expect(updated).toContain('# keep comment');
    expect(updated).toContain('username: alice');
    expect(updated).toContain('  nested: true');
  });
  it('updates a first-line token in place and adds a password without destroying it', () => {
    expect(updatePassSecret(`${uri}\nkeep\n`, 'totp', next)).toBe(`${next}\nkeep\n`);
    expect(updatePassSecret(`${uri}\nkeep\n`, 'password', 'pw')).toBe(`pw\n${uri}\nkeep\n`);
    expect(updatePassSecret(`${uri}\nkeep\n`, 'note', 'new note')).toBe(`${uri}\nnew note`);
  });
  it('converts bare seeds on write to interoperable OTP URIs', () => {
    const body = updatePassSecret('pw\nkeep\n', 'totp', seed);
    expect(passSecrets(body).totp).toBe(`otpauth://totp/tavya?secret=${seed}`);
  });
  it('exports notes and TOTP together, including OTP-only items', () => {
    expect(passSecrets(createPassBody({ password: 'pw', note: 'keep\n', totp: uri }))).toEqual({ password: 'pw', note: `keep\n${uri}\n`, totp: uri });
    expect(passSecrets(createPassBody({ note: 'keep\n', totp: uri }))).toEqual({ note: 'keep\n', totp: uri });
  });
  it('does not mistake HOTP for TOTP or accept it on TOTP writes', () => {
    expect(passSecrets(`pw\notpauth://hotp/x?secret=${seed}&counter=0\n`).totp).toBeUndefined();
    expect(() => updatePassSecret('pw\n', 'totp', `otpauth://hotp/x?secret=${seed}`)).toThrow(/TOTP/);
  });
});

it('supports gopass key-value TOTP and otpauth fields without a YAML separator', () => {
  expect(passSecrets(`pw\ntotp: ${seed}\nusername: alice\n`).totp).toBe(seed);
  expect(passSecrets(`pw\notpauth: ${uri}\n`).totp).toBe(uri);
  const updated = updatePassSecret(`pw\ntotp: ${seed}\nusername: alice\n`, 'totp', next);
  expect(updated).toBe(`pw\n${next}\nusername: alice\n`);
  expect(updatePassSecret(`pw\notpauth: ${uri}\n`, 'totp', next)).toBe(`pw\n${next}\n`);
});

// pass-otp takes only a line whose first word starts `otpauth://`; gopass reads
// such a line too, before a `totp` field. So every TOTP tavya writes is one.
it('writes the TOTP of a login with a YAML note as a bare line before the `---`', () => {
  const body = createPassBody({ password: 'pw', note: '---\nurl: https://example.com\n', totp: uri });
  expect(body).toBe(`pw\n${uri}\n---\nurl: https://example.com\n`);
  expect(passSecrets(body)).toMatchObject({ password: 'pw', totp: uri });
  expect(passSecrets(updatePassSecret(body, 'totp', next)).totp).toBe(next);
  expect(updatePassSecret(body, 'totp', next)).toBe(`pw\n${next}\n---\nurl: https://example.com\n`);
  // A YAML note holding only the token keeps no empty mapping behind.
  expect(updatePassSecret(`pw\n---\ntotp: ${seed}\n`, 'totp', next)).toBe(`pw\n${next}\n`);
});

it('keeps a login’s username beside its note', () => {
  expect(createPassBody({ password: 'pw', note: 'keep\n' }, 'alice')).toBe('pw\nusername: alice\nkeep\n');
  expect(createPassBody({ password: 'pw' }, 'alice')).toBe('pw\nusername: alice\n');
  expect(createPassBody({ password: 'pw', note: 'username: bob\nkeep\n' }, 'alice')).toBe('pw\nusername: bob\nkeep\n');
  expect(createPassBody({ password: 'pw', note: '---\nusername: 42\n' }, 'alice')).toBe('pw\n---\nusername: 42\n');
  expect(createPassBody({ password: 'pw', note: '---\nurl: x\n', totp: uri }, 'alice')).toBe(`pw\n${uri}\n---\nurl: x\nusername: alice\n`);
  // A note written over an entry replaces its note, never its field lines: the username stays its own line.
  expect(updatePassSecret('pw\nusername: alice\nkeep\n', 'note', 'Username: admin\nnew\n')).toBe('pw\nusername: alice\nnew\n');
});

it('uses the same token precedence as gopass when several representations coexist', () => {
  const body = `pw\ntotp: ${seed}\notpauth: ${next}\n`;
  expect(passSecrets(body).totp).toBe(next);
  const rotated = updatePassSecret(body, 'totp', uri);
  expect(passSecrets(rotated).totp).toBe(uri);
  const appended = `pw\ntotp: ${seed}\n${next}\n`;
  expect(passSecrets(appended).totp).toBe(next);
  expect(passSecrets(updatePassSecret(appended, 'totp', uri)).totp).toBe(uri);
});


describe('typed password-store exports', () => {
  const cases = [
    ['api-key', 'secret', 'key-with-special-characters'],
    ['api-key', 'secret', 'multi\nline\r\nkey'],
    ['note', 'note', 'first line\n---\nlast line\n'],
    ['ssh-key', 'privateKey', '-----BEGIN PRIVATE KEY-----\nsynthetic\n'],
    ['env', 'env', 'TOKEN=a\nOTHER=b\n'],
    ['passkey', 'passkey', '{"credentialId":"test","privateKey":"test"}'],
  ] as const;
  it.each(cases)('round-trips and rotates %s/%s without losing metadata', (type, field, value) => {
    const item = { type, label: 'A label', username: 'alice', domains: ['example.com'], secrets: { [field]: value } };
    const body = createPassItem(item);
    expect(parsePassItem(body)).toEqual(item);
    expect(parsePassItem(updatePassSecret(body, field, value + '!'))).toEqual({
      ...item,
      secrets: { [field]: value + '!' },
    });
    if (type === 'api-key' && !value.includes('\n')) expect(body.split('\n')[0]).toBe(value);
  });
  it('keeps native login formatting and rejects unrepresentable fields', () => {
    expect(createPassItem({ type: 'login', secrets: { password: 'pw', totp: uri } })).toMatch(/^pw\n/);
    expect(() => createPassItem({ type: 'api-key', secrets: { password: 'wrong' } })).toThrow();
  });
  it('does not silently downgrade corrupt or future typed data to a login', () => {
    expect(() => parsePassItem('\nkarmax-vault-item:1\n{broken')).toThrow();
    expect(() => parsePassItem('\nkarmax-vault-item:99\n{}')).toThrow();
  });
  it.each([`pw\n${uri}\n`, `pw\n---\ntotp: ${seed}\n`, `${uri}\nnotes`])(
    'preserves TOTP when replacing notes: %s',
    (body) => {
      const updated = updatePassSecret(body, 'note', 'replacement notes');
      expect(passSecrets(updated).totp).toBeDefined();
      expect(updated).toContain('replacement notes');
    },
  );
});

it('does not allow encrypted payload metadata to redirect a connector import', () => {
  const body =
    '\nkarmax-vault-item:1\n' +
    JSON.stringify({
      type: 'note',
      secrets: { note: 'text' },
      externalId: 'victim',
      revision: 'forged',
      fields: ['password'],
    });
  expect(parsePassItem(body)).toEqual({ type: 'note', secrets: { note: 'text' } });
});


it('rejects multiline password rotations instead of silently changing the pass fields', () => {
  expect(()=>updatePassSecret('old\nnotes','password','first\nsecond')).toThrow(/one line/);
});


it('reads typed entries edited with CRLF line endings without changing the secret bytes', () => {
  const item={type:'note' as const,label:'note',secrets:{note:'one\ntwo\r\n'}};
  expect(parsePassItem(createPassItem(item).replaceAll('\n','\r\n'))).toEqual(item);
});

describe('named fields: `Key: value` lines (wiki features/blind-use § Bank sign-ins)', () => {
  const bank = 'hunter2\nusername: alice\nPIN: 482910\nMemorable word: kingfisher\nurl: https://online.bank.example/login\nCustomer number: 12345678\n'
    + 'Call 0800 if locked out\nhttps://bank.example/help\nlogin: 99887766\n';
  it('reads every later Key: value line as a named field, secret unless url/login/user/email', () => {
    expect(parsePassItem(bank)).toEqual({
      type: 'login',
      username: 'alice',
      domains: ['online.bank.example'],
      named: [
        { name: 'PIN', value: '482910', secret: true },
        { name: 'Memorable word', value: 'kingfisher', secret: true },
        { name: 'url', value: 'https://online.bank.example/login', secret: false },
        { name: 'Customer number', value: '12345678', secret: true },
        { name: 'login', value: '99887766', secret: false },
      ],
      secrets: { password: 'hunter2', note: 'Call 0800 if locked out\nhttps://bank.example/help\n' },
    });
  });
  it('takes every url: line as a site (browserpass): the first is the url field, the others stay in the note', () => {
    const body = 'pw\nurl: https://digidocs.natwest.com/\nCRN: 1234567890\nURL: www.onlinebanking.natwest.com/login\nurl: "https://digidocs.natwest.com/x"\nurl://odd\n';
    const parsed = parsePassItem(body);
    expect(parsed.domains).toEqual(['digidocs.natwest.com', 'www.onlinebanking.natwest.com']);
    expect(parsed.named).toEqual([{ name: 'url', value: 'https://digidocs.natwest.com/', secret: false }, { name: 'CRN', value: '1234567890', secret: true }]);
    expect(parsed.secrets.note).toBe('URL: www.onlinebanking.natwest.com/login\nurl: "https://digidocs.natwest.com/x"\nurl://odd\n');
  });
  it('keys are case-insensitive, the first of each wins, and lines that do not parse stay in the note', () => {
    const body = 'pw\npin: 1111\nPIN: 2222\n  indented: no\n# comment: no\nempty:\n- item: no\nUrl://odd\n';
    const parsed = parsePassItem(body);
    expect(parsed.named).toEqual([{ name: 'pin', value: '1111', secret: true }]);
    expect(parsed.secrets.note).toBe('PIN: 2222\n  indented: no\n# comment: no\nempty:\n- item: no\nUrl://odd\n');
  });
  it('takes the username from login/user/email when no username line says it', () => {
    expect(parsePassItem('pw\nemail: a@b.example\nlogin: 42\n').username).toBe('42');
    expect(parsePassItem('pw\nEmail: a@b.example\n').username).toBe('a@b.example');
  });
  it('leaves OTP lines and built-in names to what reads them', () => {
    const parsed = parsePassItem(`pw\ntotp: ${seed}\npassword: other\nPIN: 1\n`);
    expect(parsed.named).toEqual([{ name: 'PIN', value: '1', secret: true }]);
    expect(parsed.secrets.totp).toBe(seed);
    expect(parsed.secrets.note).toBe(`totp: ${seed}\npassword: other\n`);
  });
  it('rewrites a field in place, byte for byte otherwise (CRLF, spacing, no final newline)', () => {
    expect(updatePassSecret(bank, 'named:pin', '000111')).toBe(bank.replace('PIN: 482910', 'PIN: 000111'));
    expect(updatePassSecret(bank, 'named:memorable word', 'heron')).toBe(bank.replace('kingfisher', 'heron'));
    const crlf = 'pw\r\nPIN:\t1234\r\nnote line\r\nSort code:   12-34-56';
    expect(updatePassSecret(crlf, 'named:sort code', '65-43-21')).toBe('pw\r\nPIN:\t1234\r\nnote line\r\nSort code:   65-43-21');
    expect(updatePassSecret(crlf, 'named:pin', '9')).toBe('pw\r\nPIN:\t9\r\nnote line\r\nSort code:   12-34-56');
  });
  it('adds a new field after the others, and refuses a value of several lines', () => {
    expect(updatePassSecret('pw\nPIN: 1\nnote\n', 'named:memorable word', 'heron')).toBe('pw\nPIN: 1\nmemorable word: heron\nnote\n');
    expect(updatePassSecret('pw\nnote', 'named:pin', '1')).toBe('pw\nnote\npin: 1\n');
    expect(updatePassSecret('pw', 'named:pin', '1')).toBe('pw\npin: 1\n');
    expect(() => updatePassSecret('pw\nPIN: 1\n', 'named:pin', 'a\nb')).toThrow(/one line/);
  });
  it('a note write keeps the field lines where they are', () => {
    expect(updatePassSecret(bank, 'note', 'New note\n')).toBe(
      'hunter2\nusername: alice\nPIN: 482910\nMemorable word: kingfisher\nurl: https://online.bank.example/login\nCustomer number: 12345678\nNew note\nlogin: 99887766\n');
    expect(parsePassItem(updatePassSecret(bank, 'note', 'New note\n')).secrets.note).toBe('New note\n');
  });
  it('a password or TOTP write leaves the fields alone', () => {
    expect(updatePassSecret(bank, 'password', 'new')).toBe(bank.replace('hunter2', 'new'));
    const withTotp = updatePassSecret(bank, 'totp', uri);
    expect(withTotp.startsWith(bank)).toBe(true);
    expect(parsePassItem(withTotp).named).toEqual(parsePassItem(bank).named);
  });
  it('gopass YAML: quoted values are unquoted and stay quoted when rewritten; blocks are no fields', () => {
    const body = 'pw\n---\npin: "0123"\nword: plain\nblock: |\n  text\nlist: [1, 2]\n';
    const parsed = parsePassItem(body);
    expect(parsed.named).toEqual([{ name: 'pin', value: '0123', secret: true }, { name: 'word', value: 'plain', secret: true }]);
    expect(updatePassSecret(body, 'named:pin', '0456')).toBe(body.replace('"0123"', '"0456"'));
    expect(updatePassSecret(body, 'named:word', 'a: b')).toBe(body.replace('word: plain', 'word: "a: b"'));
    expect(parsePassItem(updatePassSecret(body, 'named:word', 'a: b')).named?.[1]?.value).toBe('a: b');
  });
  it('exports a login with its named fields, which read back the same', () => {
    const body = createPassItem({ type: 'login', username: 'alice', secrets: { password: 'pw', note: 'keep\n' },
      named: [{ name: 'PIN', value: '1234', secret: true }, { name: 'Customer number', value: '42', secret: true }] });
    expect(body).toBe('pw\nusername: alice\nPIN: 1234\nCustomer number: 42\nkeep\n');
    expect(parsePassItem(body)).toMatchObject({ username: 'alice', named: [{ name: 'PIN', value: '1234' }, { name: 'Customer number', value: '42' }],
      secrets: { password: 'pw', note: 'keep\n' } });
  });
});
