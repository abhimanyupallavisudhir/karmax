// The shared message-form policy (src/domain/message-forms.ts): what a form
// is, where it may save, and what an agent is told when it may not.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  FORM_LIMITS, FORM_SAVE_TARGETS, assertMessageForms, checkForm, compileFormRoute, fillFormTemplate, formFences, formMediaKind, formMediaRefs,
  formSaveTarget, formValues, messageFormPolicy, messageFormProblems, parseForm, refusedFormsNotice, withRefusedForms,
} from '../src/domain/message-forms.js';

const fence = (spec: unknown) => `\`\`\`form\n${typeof spec === 'string' ? spec : JSON.stringify(spec, null, 2)}\n\`\`\``;
const MEDIA_FORMS: unknown[] = [
  { label: 'Which logo?', options: [{ label: 'Bold', media: 'logos/a.png' }, { media: 'logos/calm-blue.png', recommended: true }, 'Neither (Recommended)'] },
  { fields: ['Signups this week: ![chart](charts/signups.png)', { name: 'go', type: 'toggle' }, { name: 'why', type: 'voice', optional: true }, 'The end.'] },
  { fields: [{ name: 'photo', type: 'photo' }, { name: 'doc', type: 'file', accept: 'application/pdf', multiple: true }, { name: 'clip', type: 'recording' }] },
  { fields: [{ name: 'where', type: 'spot', media: 'https://example.com/shot.png', label: 'Click where it is wrong' }, { name: 'reply', type: 'draft', default: 'Hi Leo' }] },
  { fields: [{ name: 'where', type: 'spot' }] },
  { fields: [{ name: 'reply', type: 'draft' }] },
  { fields: [{ name: 'k', type: 'photo' }], save: { method: 'PUT', path: '/api/settings/x', body: { a: '{{k}}' } } },
  { label: 'Which?', options: [{ label: 'A', media: 'javascript:alert(1)' }] },
  { label: 'Which?', options: [{ label: 'A', media: '../../etc/passwd' }, { label: 'B', media: 'http://example.com/b.png' }] },
  { fields: Array.from({ length: 12 }, (_, i) => `Block ${i}`).concat(['x']).map((b, i) => i === 12 ? { name: 'a' } as any : b) },
];
const secretForm = (save: unknown) => JSON.stringify({ fields: [{ name: 'key', label: 'API key', type: 'secret' }], save });

describe('message forms: the shared validator', () => {
  it('accepts every documented settings save, and says where it goes', () => {
    const ok = [
      secretForm({ method: 'POST', path: '/api/projects/p/secrets', body: { name: 'OPENAI_API_KEY', value: '{{key}}' } }),
      secretForm({ method: 'PUT', path: '/api/settings/included-model', body: { managementKey: '{{key}}' } }),
      secretForm({ method: 'PUT', path: '/api/settings/oauth-apps/accounts.google.com', body: { clientId: 'x', clientSecret: '{{key}}' } }),
      secretForm({ method: 'PUT', path: '/api/organizations/o/world-providers/e2b', body: { apiKey: '{{key}}' } }),
      JSON.stringify({ fields: [{ name: 'region' }], save: { method: 'PUT', path: '/api/settings/installation', body: { region: '{{region}}' } } }),
      JSON.stringify({ fields: [{ name: 'name' }], save: { method: 'patch', path: '/api/projects/p', body: { name: '{{name}}' } } }),
    ];
    for (const source of ok) expect(checkForm(source), source).toMatchObject({ ok: true });
    const verdict = checkForm(ok[0]!);
    expect(verdict.ok && verdict.target).toEqual({ target: FORM_SAVE_TARGETS[0], params: { project: 'p' } });
    // Specific rows win over the catch-all: the included model's key is a secret store, installation settings are not.
    expect(formSaveTarget({ method: 'PUT', path: '/api/settings/included-model' })?.target.secret).toBe(true);
    expect(formSaveTarget({ method: 'PUT', path: '/api/settings/installation' })?.target.secret).toBeUndefined();
  });

  it('refuses a save outside settings, naming the path and the allowed routes', () => {
    const verdict = checkForm(JSON.stringify({ fields: [{ name: 'who' }], save: { method: 'POST', path: '/api/organizations/o/members', body: { userId: '{{who}}' } } }));
    expect(verdict).toMatchObject({ ok: false, outside: true, problem: "save POST /api/organizations/o/members isn't an allowed settings route" });
    const [problem] = messageFormProblems(`Add them?\n\n${fence(JSON.stringify({ fields: [{ name: 'who' }], save: { method: 'POST', path: '/api/organizations/o/members' } }))}`);
    expect(problem).toMatch(/^the form: save POST \/api\/organizations\/o\/members isn't an allowed settings route; allowed: POST \/api\/projects\/:project\/secrets, /);
    // A route's method is part of it; a query string or an extra segment is another route.
    for (const [method, p] of <Array<[string, string]>>[['PUT', '/api/projects/p/secrets'], ['PATCH', '/api/projects/p?x=1'], ['POST', '/api/projects/p/secrets/extra'],
      ['PUT', '/api/settings/project/p/software-dev?scope=global']])
      expect(formSaveTarget({ method, path: p }), `${method} ${p}`).toBeUndefined();
  });

  it('refuses a secret saved where it can be read back', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ method: 'PATCH', path: '/api/projects/p', body: { name: '{{key}}' } }, /not a secret store, so it could be read back/],
      [{ method: 'PUT', path: '/api/settings/installation', body: { siteName: '{{key}}' } }, /not a secret store/],
      [{ method: 'POST', path: '/api/projects/p/secrets', body: { name: '{{key}}', value: 'x' } }, /saved under "name", which can be read back; use a write-only key \(value, /],
      [{ method: 'POST', path: '/api/projects/p/secrets', body: { name: 'K', value: 'Bearer {{key}}' } }, /whole value/],
      [{ method: 'POST', path: '/api/vault/items', body: { label: 'x', fields: [{ note: '{{key}}' }] } }, /saved under "note"/],
    ];
    for (const [save, reason] of cases) {
      const verdict = checkForm(secretForm(save));
      expect(verdict.ok, JSON.stringify(save)).toBe(false);
      expect(!verdict.ok && verdict.problem).toMatch(reason);
    }
    // A secret field needs a save at all.
    expect(checkForm('{"fields":[{"name":"key","type":"password"}]}')).toMatchObject({ ok: false, problem: expect.stringMatching(/no "save"/) });
  });

  it('says what is wrong with an unreadable form', () => {
    expect(checkForm('{nope')).toMatchObject({ ok: false, problem: expect.stringMatching(/^its JSON could not be read \(/) });
    expect(checkForm('{"fields": []}')).toMatchObject({ ok: false, problem: expect.stringMatching(/no fields/) });
    expect(checkForm('{"fields":[{"name":"a"}],"save":{"method":"DELETE","path":"/api/projects/p"}}')).toMatchObject({ ok: false, problem: expect.stringMatching(/POST, PUT or PATCH/) });
  });

  it('finds forms as the console does, and refuses a message for any bad one', () => {
    const text = `One:\n\n${fence({ options: ['A', 'B'] })}\n\nTwo:\n\n\`\`\`FORM extra\n{"fields":[{"name":"x"}],"save":{"path":"/api/user/delete"}}\n\`\`\`\n\n\`\`\`json\n{"fields":[]}\n\`\`\``;
    expect(formFences(text).map((f) => f.source.slice(0, 12))).toEqual(['{\n  "options', '{"fields":[{']);
    expect(messageFormProblems(text)).toEqual([expect.stringMatching(/^form 2: save POST \/api\/user\/delete isn't an allowed settings route; allowed: /)]);
    expect(() => assertMessageForms(text)).toThrow(/form 2: save POST \/api\/user\/delete isn't .* Nothing was sent: fix the form and try again\./);
    try { assertMessageForms(text); } catch (error) { expect((error as { status?: number }).status).toBe(400); }
    expect(() => assertMessageForms(`No form here, just \`code\`.\n\n${fence({ options: ['Yes', 'No'] })}`)).not.toThrow();
  });

  it('marks a refused form in a message it cannot refuse, once, keeping its source', () => {
    const bad = JSON.stringify({ fields: [{ name: 'key', type: 'secret' }], save: { method: 'PATCH', path: '/api/projects/p', body: { name: '{{key}}' } } });
    const good = fence({ options: ['Yes', 'No'] });
    const said = `Paste it:\r\n\r\n${fence(bad)}\r\n\r\nOr:\r\n\r\n${good}`;
    const { text, problems } = withRefusedForms(said);
    expect(problems).toEqual([expect.stringMatching(/^form 1: it saves a secret field to PATCH \/api\/projects\/p, which is not a secret store/)]);
    expect(text).toBe(`Paste it:\n\n\`\`\`form-refused\nForm not shown: it saves a secret field to PATCH /api/projects/p, which is not a secret store, so it could be read back.\n${bad}\n\`\`\`\n\nOr:\n\n${good}`);
    expect(formFences(text)).toHaveLength(1);
    expect(withRefusedForms(text)).toEqual({ text, problems: [] });
    expect(withRefusedForms('Nothing to see.')).toEqual({ text: 'Nothing to see.', problems: [] });
    expect(refusedFormsNotice(problems)).toMatch(/^Your last message's form was not shown to anyone \(form 1: .*\)\. Ask again with a corrected form\.$/);
  });

  it('fills a save with the submitted values of the form\'s own fields only', () => {
    const { form } = parseForm(JSON.stringify({ fields: [{ name: 'key', type: 'secret' }, { name: 'n', type: 'number' }, { name: 'tags', multiple: true, options: ['a', 'b'] }],
      save: { method: 'POST', path: '/api/vault/items', body: { label: 'K {{n}}', value: '{{key}}', count: '{{n}}', tags: '{{tags}}', other: '{{nope}}' } } }));
    const values = formValues(form!, { key: 'sk-1', n: 3, tags: ['a'], nope: 'injected', extra: { deep: 1 } });
    expect(values).toEqual({ key: 'sk-1', n: 3, tags: ['a'] });
    expect(fillFormTemplate(form!.save!.body, values)).toEqual({ label: 'K 3', value: 'sk-1', count: 3, tags: ['a'], other: '' });
  });

  it('serves the console a policy it can compile', () => {
    const policy = JSON.parse(JSON.stringify(messageFormPolicy()));
    expect(policy.targets).toEqual(FORM_SAVE_TARGETS);
    expect(policy.secretKeys).toContain('clientSecret');
    expect(compileFormRoute('PUT /api/settings/*').pattern.test('/api/settings/a/b-c')).toBe(true);
    expect(compileFormRoute('PATCH /api/organizations/:organization').pattern.exec('/api/organizations/o')?.groups).toEqual({ organization: 'o' });
  });

  it('reads every form exactly as the console draws it (web/markdown.js parseForm)', () => {
    const file = path.join(__dirname, '..', 'web', 'markdown.js');
    const context = vm.createContext({});
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    const webParse = (context as { KarmaxMarkdown: { parseForm: (s: string) => unknown } }).KarmaxMarkdown.parseForm;
    const corpus = [
      '{"label": "Which database?", "options": ["Postgres", {"value": "sqlite", "label": "SQLite", "hint": "One file"}]}',
      JSON.stringify({ title: 'Deploy', fields: [{ name: 'region', options: ['eu', 'us'], default: 'eu' }, { name: 'customDomain', optional: true },
        { name: 'budget', type: 'number', min: 0, max: '9' }, { name: 'f', type: 'choice', multiple: true, options: ['A'] }, { name: 'notes', type: 'textarea' },
        { name: 'go', type: 'boolean', label: 'Go now' }, { name: 'go' }, 'not a field', { name: 'n m<x>', type: 'checkbox' }, { type: 'choice' }, { name: 'q', required: false }] }),
      secretForm({ method: 'post', path: '/api/projects/p/secrets', body: { name: 'K', value: '{{key}}' } }),
      JSON.stringify({ fields: [{ name: 'pw', type: 'password', default: 'x' }], save: { path: '/api/vault/items' }, submit: 'Keep it' }),
      '[{"name": "a"}]', '{nope', '7', 'null', '{"fields": []}', '{"options": []}',
      '{"fields":[{"name":"k","type":"secret"}]}',
      ...['DELETE', 'GET'].map((method) => JSON.stringify({ fields: [{ name: 'a' }], save: { method, path: '/api/x' } })),
      ...['https://evil.example/api/x', '/api/../x', '/login', '/api/a b'].map((p) => JSON.stringify({ fields: [{ name: 'a' }], save: { path: p } })),
      // One-time codes (wiki features/time-limited-asks): by type, alias, words; a form's own limit.
      JSON.stringify({ fields: [{ name: 'code', type: 'code' }, { name: 'otp', type: 'otp' }, { name: 'c', label: "6-digit code from Google's text", type: 'text' }, { name: 'zip', label: 'Zip code' }] }),
      JSON.stringify({ expiresInMinutes: 3, fields: [{ name: 'done', options: ['Approved on my phone'] }] }),
      // Their built-in Resend (wiki features/time-limited-asks § Resend): an agent's own resend option or toggle gives way to it.
      JSON.stringify({ expiresInMinutes: 3, fields: [{ name: 'done', options: ['Approved on my phone', 'Send it again', 'resend'] }] }),
      JSON.stringify({ fields: [{ name: 'code', type: 'code' }, { name: 'none', type: 'toggle', label: "No text arrived (I'll have Google resend it)" }] }),
      JSON.stringify({ fields: [{ name: 'pick', options: ['Resend code', 'Other'] }] }),
      JSON.stringify({ expiresInMinutes: 'soon', fields: [{ name: 'a' }] }), JSON.stringify({ expiresInMinutes: 900, fields: [{ name: 'a', type: 'code' }] }),
      JSON.stringify({ title: 'x'.repeat(300), fields: Array.from({ length: 25 }, (_, i) => ({ name: `f${i}`, options: Array.from({ length: 60 }, (_, j) => `o${j}`) })) }),
      ...MEDIA_FORMS.map((spec) => JSON.stringify(spec)),
    ];
    for (const source of corpus) expect(JSON.parse(JSON.stringify(parseForm(source))), source.slice(0, 80)).toEqual(JSON.parse(JSON.stringify(webParse(source))));
  });
});

describe('message forms: media and media answers (wiki features/form-media § Media, § Answers)', () => {
  const parsed = (spec: unknown) => parseForm(JSON.stringify(spec));
  const problem = (spec: unknown) => { const verdict = checkForm(JSON.stringify(spec)); return verdict.ok ? undefined : verdict.problem; };

  it('takes media on options, a label from the file when none is given, and the recommended one either way', () => {
    const { form } = parsed(MEDIA_FORMS[0]);
    expect(form!.fields[0]!.options).toEqual([
      { value: 'Bold', label: 'Bold', media: 'logos/a.png' },
      { value: 'Calm blue', label: 'Calm blue', media: 'logos/calm-blue.png', recommended: true },
      { value: 'Neither', label: 'Neither', recommended: true },
    ]);
    expect(form!.quick).toBe(true);
    expect(formMediaRefs(form!)).toEqual(['logos/a.png', 'logos/calm-blue.png']);
  });

  it('shows text and pictures between fields, where they were put', () => {
    const { form } = parsed(MEDIA_FORMS[1]);
    expect(form!.blocks).toEqual([{ at: 0, markdown: 'Signups this week: ![chart](charts/signups.png)' }, { at: 2, markdown: 'The end.' }]);
    expect(form!.fields.map((field) => [field.name, field.type, field.optional])).toEqual([['go', 'toggle', true], ['why', 'voice', true]]);
    expect(formMediaRefs(form!)).toEqual(['charts/signups.png']);
  });

  it('reads the answer types and their aliases: a photo is a file taking pictures', () => {
    const { form } = parsed(MEDIA_FORMS[2]);
    expect(form!.fields.map((field) => [field.type, field.accept, field.multiple])).toEqual([['file', 'image', false], ['file', 'pdf', true], ['voice', undefined, undefined]]);
    const { form: other } = parsed(MEDIA_FORMS[3]);
    expect(other!.fields.map((field) => [field.type, field.media, field.default])).toEqual([
      ['spot', 'https://example.com/shot.png', undefined], ['draft', undefined, 'Hi Leo']]);
  });

  it('refuses, saying why: a spot without its image, a draft without its text, files saved to settings, media from elsewhere', () => {
    expect(problem(MEDIA_FORMS[4])).toBe('field "Where" (spot) needs "media": the image to mark');
    expect(problem(MEDIA_FORMS[5])).toBe('field "Reply" (draft) needs the draft\'s text in "default"');
    expect(problem(MEDIA_FORMS[6])).toMatch(/saves to settings but asks for a file, a recording or a mark/);
    expect(problem(MEDIA_FORMS[7])).toBe('its media "javascript:alert(1)" is neither a path in your world nor an https:// URL');
    expect(problem(MEDIA_FORMS[8])).toBe('its media "../../etc/passwd" is not a plain path inside your world');
    expect(problem({ label: 'Which?', options: [{ label: 'B', media: 'http://example.com/b.png' }] })).toMatch(/neither a path in your world nor an https/);
    expect(problem({ label: 'Which?', options: [{ label: 'B', media: '/etc/hosts' }] })).toBeUndefined();
  });

  it('holds its limits: blocks, their text, a draft, media per form', () => {
    expect(problem(MEDIA_FORMS[9])).toBe(`it has more than ${FORM_LIMITS.blocks} text or media blocks`);
    expect(problem({ fields: ['x'.repeat(FORM_LIMITS.blockText + 1), { name: 'a' }] })).toMatch(/over 4000 characters/);
    expect(problem({ fields: [{ name: 'r', type: 'draft', default: 'x'.repeat(FORM_LIMITS.draft + 1) }] })).toMatch(/over 20000 characters/);
    const many = { label: 'Which?', options: Array.from({ length: FORM_LIMITS.media + 1 }, (_, i) => ({ label: `L${i}`, media: `m/${i}.png` })) };
    expect(problem(many)).toBe(`it shows ${FORM_LIMITS.media + 1} media files; at most ${FORM_LIMITS.media} per form`);
  });

  it('is taught to agents with one picture-options example that parses', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent', 'prompt.ts'), 'utf8');
    const example = /e\.g\. (\{"label": "Which logo\?".*?\]\})/.exec(source)?.[1];
    const { form } = parseForm(example!);
    expect(form!.fields[0]!.options!.map((option) => [option.label, option.media, option.recommended])).toEqual([
      ['Bold', 'logos/bold.png', true], ['Calm', 'logos/calm.png', undefined]]);
  });

  it('names the kind of each media by its name', () => {
    expect(['a.PNG', 'b.mp4', 'c.m4a', 'd.pdf', 'e.md', 'f.html', 'g.csv', 'h.bin', 'https://x.example/img?id=1', 'https://x.example/a.webm']
      .map(formMediaKind)).toEqual(['image', 'video', 'audio', 'pdf', 'markdown', 'html', 'text', 'file', 'image', 'video']);
  });

  it('refuses one form of a message by its index, as for media that could not be saved', () => {
    const text = `${fence(MEDIA_FORMS[0] as object)}\n\n${fence(MEDIA_FORMS[1] as object)}`;
    const { text: kept, problems } = withRefusedForms(text, new Map([[1, 'its media charts/signups.png could not be saved: no such file in your world']]));
    expect(problems).toEqual(['form 2: its media charts/signups.png could not be saved: no such file in your world']);
    expect(formFences(kept)).toHaveLength(1);
    expect(kept).toContain('```form-refused');
  });
});
