// An agent's form, end to end in the console: every unanswered one is live,
// however far the conversation has moved on; what a person submits is sent as their ordinary reply; a quick
// question answers in one click; a form that saves writes the setting from the
// person's browser and tells the agent only that it was saved — the secret
// never enters the conversation; a form that would leak a secret or write
// outside settings is not shown; an answered form is read-only.
// Run: node web/message-forms.browser.test.cjs   (FORMS_SCREENSHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const shots = process.env.FORMS_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { fakeConsole, launch, messageFormPolicy } = require('../tests/helpers/fake-console.cjs');

const T0 = Date.now() - 3600_000;
const fence = (spec) => `\`\`\`form\n${JSON.stringify(spec, null, 2)}\n\`\`\``;
const deploy = `Before I deploy, two choices:\n\n${fence({ title: 'Deploy', fields: [
  { name: 'region', label: 'Region', options: [{ value: 'eu-west-1', label: 'Europe' }, { value: 'us-east-1', label: 'US East' }] },
  { name: 'domain', label: 'Domain', placeholder: 'example.com', optional: true },
  { name: 'features', label: 'Features', multiple: true, options: ['Sign-in', 'Payments'] },
  { name: 'now', label: 'Deploy right away', type: 'toggle' },
] })}`;
const quick = `Which database?\n\n${fence({ options: ['Postgres', 'SQLite'] })}`;
const secure = `I need an OpenAI key.\n\n${fence({ fields: [{ name: 'key', label: 'OpenAI API key', type: 'secret' }],
  save: { method: 'POST', path: '/api/projects/p/secrets', body: { name: 'OPENAI_API_KEY', value: '{{key}}' } } })}`;
const leaky = `${fence({ fields: [{ name: 'key', type: 'secret' }], save: { method: 'PATCH', path: '/api/projects/p', body: { name: '{{key}}' } } })}`;
// The included model's OpenRouter management key: an installation setting whose key is write-only.
const includedModel = `${fence({ fields: [{ name: 'key', label: 'OpenRouter management key', type: 'secret' }],
  save: { method: 'PUT', path: '/api/settings/included-model', body: { managementKey: '{{key}}' } }, submit: 'Turn on the included model' })}`;
const leakyInstallation = `${fence({ fields: [{ name: 'key', type: 'secret' }], save: { method: 'PUT', path: '/api/settings/installation', body: { siteName: '{{key}}' } } })}`;
// #1060's escalation, verbatim but for the steps before the form.
const googleClientAsk = `Sign-in apps is live on tavya.io. To connect Google's own Gmail MCP, tavya needs a Google OAuth client.

1. Open https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp&clientType=web&isAgent=true.
6. Paste the Client ID and Client secret below. They go straight into Installation → Sign-in apps; the secret never enters this conversation.

\`\`\`form
{"title": "Google OAuth client for tavya", "fields": [{"name": "clientId", "label": "Client ID", "type": "text", "placeholder": "….apps.googleusercontent.com"}, {"name": "clientSecret", "label": "Client secret", "type": "secret"}], "submit": "Save", "save": {"method": "PUT", "path": "/api/settings/oauth-apps/accounts.google.com", "body": {"clientId": "{{clientId}}", "clientSecret": "{{clientSecret}}"}}}
\`\`\`

After you save, I'll ask admin_docs #6 to request the Gmail connection.`;
const outside = `${fence({ fields: [{ name: 'who' }], save: { method: 'POST', path: '/api/organizations/o/members', body: { userId: '{{who}}', role: 'owner' } } })}`;

(async () => {
  const browser = await launch();
  try {
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 1, title: 'Ship it', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
    // `options.view` overrides the task's view; `options.api` answers first.
    const open = async (messages, colorScheme = 'light', options = {}) => {
      const view = { taskId: 't', stage: 'do', status: 'waiting', workflow: 'software-dev', messages,
        actions: [{ name: 'followUp', label: 'Send', enabled: true }], waitingFor: { kind: 'human', reason: 'question' }, ...options.view };
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 }, colorScheme });
      // Profile → Markdown rendering is a per-browser switch (`options.markdown: false` turns it off).
      if (options.markdown === false) await context.addInitScript(() => localStorage.setItem('karmax-md-render', '0'));
      const sent = [];
      const { sockets } = await fakeConsole(context, { project, tasks: [task], async api(p, request) {
        if (request.method() !== 'GET') {
          if (p === '/api/console/timings') return { ok: true }; // the page's own load timing, not a person's write
          const body = request.postDataJSON();
          sent.push({ path: p, body });
          if (p === '/api/tasks/t/signal' || p === '/api/tasks/t/messages') {
            const message = { id: `u${sent.length}`, role: 'user', author: 'user:u', text: body.text, ts: Date.now(), ...(body.to ? { to: body.to } : {}) };
            messages.push(message);
            return p.endsWith('/signal') ? { message, role: 'do' } : { message, notified: [] };
          }
          return { ok: true };
        }
        const answered = await options.api?.(p, request);
        if (answered !== undefined) return answered;
        if (p === '/api/tasks/t') return view;
        if (p.endsWith('/events')) return [];
        return undefined;
      } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('http://console.test/org/workspace/tasks/1');
      await page.locator('#ck-thread .msg.agent').first().waitFor();
      // A live update repaints the conversation under whatever is being typed.
      const repaint = async () => {
        sockets.at(-1).send(JSON.stringify({ type: 'view.updated', taskId: 't', projectId: 'p', payload: { stage: 'do', status: 'waiting' } }));
        await page.waitForTimeout(600);
      };
      return { context, page, errors, sent, repaint };
    };
    const signals = (sent) => sent.filter((s) => s.path === '/api/tasks/t/signal').map((s) => s.body);

    // ── #1060: an agent asks for a Google OAuth client with escalate_to_human ──
    // The exact form its agent wrote. The owner's console, opened before the
    // deploy that added Sign-in apps, refused it ("the form did not load").
    {
      const participants = [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 3 }];
      const before = () => [
        { id: 'm0', role: 'user', text: 'Connect Google\'s Gmail MCP for admin_docs #6', ts: T0 },
        { id: 'a1', role: 'agent', author: 'do', text: 'Sign-in apps is still not live on tavya.io.', ts: T0 + 1000 },
        { id: 'n2', role: 'user', text: '(Resumed: your 8-minute pause is over.)', ts: T0 + 2000 },
      ];
      // In the wait only (as #1060's escalation was): asked, live, saved where it
      // says — on its Status item, its one place (#1592: no "Input requested"
      // card repeats it in the conversation), shown on opening the task.
      const source = googleClientAsk.match(/```form\n([\s\S]*?)\n```/)[1];
      const todos = { items: [{ id: 'form:wait:0', kind: 'question', owner: 'you', section: 'you', title: 'Google OAuth client for tavya', form: source,
        body: googleClientAsk.replace(/```form\n[\s\S]*?\n```/, '').trim(), wait: true, done: false, mayDecide: true, createdAt: 0 }] };
      const { context, page, errors, sent } = await open(before(), 'light',
        { view: { participants, todos, waitingFor: { kind: 'human', audience: ['@creator'], detail: googleClientAsk } } });
      assert.equal(await page.locator('#ck-thread form.ask-form').count(), 0, 'not repeated in the conversation');
      await page.locator('#task-status [data-todo-open="form:wait:0"]').click();
      const form = page.locator('#status-tab form.ask-form.live');
      assert.equal(await form.locator('.ask-title').innerText(), 'Google OAuth client for tavya');
      assert.match(await form.locator('.ask-note').innerText(), /Saved to Sign-in apps, not into the conversation/);
      assert.equal(await form.getByLabel('Client ID').getAttribute('placeholder'), '….apps.googleusercontent.com');
      assert.equal(await form.getByLabel('Client secret').getAttribute('type'), 'password');
      assert.equal(await form.locator('.ask-submit').innerText(), 'Save');
      if (shots) { await form.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/form-escalation.png` }); }
      await form.getByLabel('Client ID').fill('2442-x.apps.googleusercontent.com');
      await form.getByLabel('Client secret').fill('GOCSPX-secret');
      await form.locator('.ask-submit').click();
      for (let i = 0; i < 80 && sent.length < 2; i++) await page.waitForTimeout(100);
      // The server saves it from the form as the agent wrote it, checked against its own list.
      assert.deepEqual(sent.map((s) => [s.path, s.body]), [
        ['/api/message-forms/save', { form: googleClientAsk.match(/```form\n([\s\S]*?)\n```/)[1],
          values: { clientId: '2442-x.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret' } }],
        // Answered on its Status item, the answer quotes the question it answers.
        ['/api/tasks/t/messages', { text: '> Re: Question · form:wait:0\n\n- Client ID: 2442-x.apps.googleusercontent.com\n- Client secret: saved\n\nSaved to Sign-in apps.', to: ['agent:do'] }],
      ], 'saved first, then the answer to the agent');
      assert.ok(!(await page.locator('#main').innerText()).includes('GOCSPX'), 'the secret is on no page');
      if (shots) await page.screenshot({ path: `${shots}/form-escalation-saved.png` });
      assert.deepEqual(errors, []);
      await context.close();

      // Said in the conversation (as escalations now are), it outlives its wait:
      // another ask replacing it leaves it there, and live.
      const asked = { id: 'ask-1', role: 'agent', author: 'do', to: ['@creator'], text: googleClientAsk, ts: T0 + 3000 };
      const replaced = await open([...before(), asked], 'light', { view: { participants,
        waitingFor: { kind: 'human', audience: ['@creator'], detail: "Let #5's agent view and edit global settings? — To save the Google OAuth client." } } });
      assert.equal(await replaced.page.locator('#ck-thread .msg.agent:not(.input-request) form.ask-form.live').count(), 1, 'the question stays, still answerable');
      assert.equal(await replaced.page.locator('#ck-thread .msg.input-request').count(), 0, 'the ask that replaced it is its Status item, not a second card');
      if (shots) { await replaced.page.locator('#ck-thread .msg.agent:not(.input-request) form.ask-form').scrollIntoViewIfNeeded(); await replaced.page.screenshot({ path: `${shots}/form-escalation-replaced.png` }); }
      assert.deepEqual(replaced.errors, []);
      await replaced.context.close();

      // Answered, the task working again: the question is still there, answered.
      const done = await open([...before(), asked, { id: 'm4', role: 'user', author: 'user:u', to: ['agent:do'],
        text: '- Client ID: 2442-x.apps.googleusercontent.com\n- Client secret: saved\n\nSaved to Sign-in apps.', ts: T0 + 4000 }],
      'light', { view: { participants, status: 'active', waitingFor: undefined } });
      assert.equal(await done.page.locator('#ck-thread form.ask-form').count(), 1, 'it does not vanish');
      assert.equal(await done.page.locator('#ck-thread form.ask-form.live').count(), 0, 'it shows as answered');
      assert.deepEqual(done.errors, []);
      await done.context.close();
    }

    // ── with Markdown rendering off, a form is still a form: it is a control, not formatting ──
    {
      const refusedPlain = 'Or:\n\n```form-refused\nForm not shown: save POST /api/organizations/o/members isn\'t an allowed settings route.\n{"fields":[{"name":"who"}]}\n```';
      const { context, page, errors, sent } = await open([{ id: 'a1', role: 'agent', text: refusedPlain, ts: T0 },
        { id: 'a2', role: 'agent', author: 'do', to: ['@creator'], text: googleClientAsk, ts: T0 + 1 }], 'light',
        { markdown: false, view: { waitingFor: { kind: 'human', audience: ['@creator'], detail: googleClientAsk } } });
      // A form the server refused says why, as with Markdown on.
      assert.equal(await page.locator('#ck-thread details.ask-form-problem summary').innerText(), "Form not shown: save POST /api/organizations/o/members isn't an allowed settings route.");
      const form = page.locator('#ck-thread form.ask-form.live');
      await form.waitFor();
      // An open question is the message's heading, said once (wiki features/form-media § Decisions).
      const asking = page.locator('#ck-thread .msg.agent', { has: page.locator('form.ask-form.live') });
      assert.equal(await asking.locator('.ask-head .ask-q').innerText(), 'Google OAuth client for tavya');
      assert.equal(await form.locator('.ask-title').count(), 0, 'not repeated in the form');
      assert.match(await form.locator('.ask-note').innerText(), /Saved to Sign-in apps, not into the conversation/);
      const text = await page.locator('#ck-thread .msg.agent', { has: page.locator('form.ask-form.live') }).innerText();
      assert.ok(text.includes('Sign-in apps is live on tavya.io.') && text.includes("After you save, I'll ask admin_docs #6"), 'the rest of the message stays plain text');
      assert.ok(!text.includes('"fields"'), 'the form is not shown as its source');
      if (shots) await page.screenshot({ path: `${shots}/form-plain-text.png` });
      await form.getByLabel('Client ID').fill('2442-x.apps.googleusercontent.com');
      await form.getByLabel('Client secret').fill('GOCSPX-secret');
      await form.locator('.ask-submit').click();
      await page.waitForFunction(() => !document.querySelector('#ck-thread form.ask-form.live'));
      assert.deepEqual(sent.map((s) => s.path), ['/api/message-forms/save', '/api/tasks/t/signal'], 'saved first, then the answer');
      assert.deepEqual(sent[0].body.values, { clientId: '2442-x.apps.googleusercontent.com', clientSecret: 'GOCSPX-secret' });
      assert.ok(!JSON.stringify(sent[1].body).includes('GOCSPX'), 'the secret is not in the answer');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── where a form may save is the server's list, read again after a deploy ──
    {
      // A target added by a deploy after this tab opened, as Sign-in apps was to #1060's owner.
      const added = fence({ title: 'Google OAuth client for tavya', fields: [{ name: 'clientSecret', label: 'Client secret', type: 'secret' }],
        save: { method: 'PUT', path: '/api/settings/sign-in-apps/accounts.google.com', body: { clientSecret: '{{clientSecret}}' } } });
      const policy = messageFormPolicy();
      const deployed = { ...policy, targets: [{ route: 'PUT /api/settings/sign-in-apps/:app', label: 'Sign-in apps', secret: true }, ...policy.targets] };
      let metaReads = 0;
      const { context, page, errors } = await open([{ id: 'a1', role: 'agent', text: added, ts: T0 }], 'light', { api: (p) => p === '/api/meta'
        ? { siteName: 'Fixture', hostLocal: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [],
          messageForms: ++metaReads === 1 ? policy : deployed } : undefined });
      // Refused by the list this tab was given; the list read again shows it, with no reload.
      const form = page.locator('#ck-thread form.ask-form.live');
      await form.waitFor();
      assert.match(await form.locator('.ask-note').innerText(), /Saved to Sign-in apps, not into the conversation/);
      assert.equal(await page.locator('#ck-thread .ask-form-problem').count(), 0);
      assert.ok(metaReads >= 2);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── an out-of-date console offers the current one, but only for a form it cannot read ──
    {
      // A form of a shape a newer console reads; this one finds no fields in it.
      const newer = fence({ title: 'Pick one', steps: [{ fields: [{ name: 'x' }] }] });
      let metaReads = 0;
      const refused = '```form-refused\nForm not shown: save POST /api/organizations/o/members isn\'t an allowed settings route.\n{"fields":[{"name":"who"}],"save":{"path":"/api/organizations/o/members"}}\n```';
      const { context, page, errors } = await open([{ id: 'a1', role: 'agent', text: newer, ts: T0 }, { id: 'a2', role: 'agent', text: `Or:\n\n${refused}`, ts: T0 + 1 }], 'light',
        { api: (p) => p === '/api/meta' ? { siteName: 'Fixture', hostLocal: true, consoleRevision: ++metaReads === 1 ? 'one' : 'two',
          agent: { provider: 'mock' }, worldProviders: [], messageForms: messageFormPolicy() } : undefined });
      const outdated = page.locator('#ck-thread .ask-form-problem.outdated');
      await outdated.waitFor();
      assert.equal(await outdated.innerText(), 'This form needs the latest Fixture.\nReload');
      // A form the server refused when the agent said it is never "out of date": it says why.
      const told = page.locator('#ck-thread details.ask-form-problem:not(.outdated)');
      assert.equal(await told.count(), 1);
      assert.equal(await told.locator('summary').innerText(), "Form not shown: save POST /api/organizations/o/members isn't an allowed settings route.");
      assert.match(await told.locator('pre').textContent(), /^\{"fields":\[\{"name":"who"\}\]/);
      if (shots) { await outdated.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/form-outdated-console.png` }); }
      const reloaded = page.waitForEvent('load');
      await outdated.getByRole('button', { name: 'Reload' }).click();
      await reloaded;
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── a general form: filled in, sent as an ordinary reply ──
    {
      const { context, page, errors, sent, repaint } = await open([
        { id: 'm0', role: 'user', author: 'user:u', text: 'Deploy the site', ts: T0 },
        { id: 'a1', role: 'agent', text: quick, ts: T0 + 1000 },
        { id: 'm1', role: 'user', author: 'user:u', text: 'Postgres', ts: T0 + 2000 },
        { id: 'a2', role: 'agent', text: deploy, ts: T0 + 3000 },
      ]);
      // The earlier, answered question is read-only; the latest form is live.
      const forms = page.locator('#ck-thread form.ask-form');
      assert.equal(await forms.count(), 2);
      assert.equal(await page.locator('#ck-thread form.ask-form.live').count(), 1);
      assert.ok(await forms.first().locator('button.ask-choice').first().isDisabled(), 'an answered form cannot be sent again');
      const live = page.locator('#ck-thread form.ask-form.live');
      assert.equal(await page.locator('#ck-thread .msg.agent', { has: page.locator('form.ask-form.live') }).locator('.ask-q').innerText(), 'Deploy');
      // Required fields are asked for before anything is sent.
      await live.locator('.ask-submit').click();
      assert.equal(signals(sent).length, 0, 'nothing is sent while a required answer is missing');
      await live.locator('label.ask-option', { hasText: 'US East' }).click();
      await live.getByLabel('Domain').fill('shop.example');
      await live.locator('label.ask-option', { hasText: 'Payments' }).click();
      await live.locator('label.ask-toggle').click();
      // A draft survives the conversation repainting under it.
      await repaint();
      assert.equal(await page.locator('#ck-thread form.ask-form.live').getByLabel('Domain').inputValue(), 'shop.example');
      await page.locator('#ck-thread form.ask-form.live .ask-submit').click();
      await page.waitForFunction(() => !document.querySelector('#ck-thread form.ask-form.live'));
      assert.deepEqual(signals(sent), [{ signal: 'followUp', role: 'do',
        text: '> Re: Question · form:a2:0\n\n- Region: US East (us-east-1)\n- Domain: shop.example\n- Features: Payments\n- Deploy right away: Yes' }]);
      // The answer shows as the person's message, and the form is now read-only.
      await page.locator('#ck-thread .msg.user', { hasText: 'shop.example' }).waitFor();
      assert.equal(await page.locator('#ck-thread form.ask-form:not(.live)').count(), 2);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── a quick question: one click answers ──
    {
      const { context, page, errors, sent } = await open([{ id: 'a1', role: 'agent', text: quick, ts: T0 }]);
      const buttons = page.locator('#ck-thread form.ask-form.live.quick button.ask-choice');
      assert.deepEqual(await buttons.allInnerTexts(), ['Postgres', 'SQLite']);
      await buttons.nth(1).click();
      await page.waitForFunction(() => !document.querySelector('#ck-thread form.ask-form.live'));
      // Named by its Needs-you id: the server heads it with what it asked, and when (wiki features/message-forms § Answers).
      assert.deepEqual(signals(sent).map((s) => s.text), ['> Re: Question · form:a1:0\n\nSQLite']);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── a secure form: the setting is written, the secret never sent ──
    {
      const { context, page, errors, sent } = await open([{ id: 'a1', role: 'agent', text: secure, ts: T0 }]);
      const form = page.locator('#ck-thread form.ask-form.live');
      assert.match(await form.locator('.ask-note').innerText(), /Saved to OPENAI_API_KEY · Workspace secrets, not into the conversation/);
      assert.equal(await form.locator('input[data-secret]').getAttribute('type'), 'password');
      await form.getByLabel('OpenAI API key').fill('sk-live-123');
      await page.locator('#ck-thread form.ask-form.live .ask-submit').click();
      await page.waitForFunction(() => !document.querySelector('#ck-thread form.ask-form.live'));
      assert.deepEqual(sent.map((s) => s.path), ['/api/message-forms/save', '/api/tasks/t/signal'], 'saved first, then the reply');
      assert.deepEqual(JSON.parse(sent[0].body.form).save, { method: 'POST', path: '/api/projects/p/secrets', body: { name: 'OPENAI_API_KEY', value: '{{key}}' } });
      assert.deepEqual(sent[0].body.values, { key: 'sk-live-123' });
      assert.equal(signals(sent)[0].text, '> Re: Question · form:a1:0\n\n- OpenAI API key: saved\n\nSaved to OPENAI_API_KEY · Workspace secrets.');
      assert.ok(!JSON.stringify(signals(sent)).includes('sk-live'), 'the secret is not in the reply');
      assert.ok(!(await page.locator('#ck-thread').innerText()).includes('sk-live'), 'nor on the page');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── the included model's management key saves to Managed compute, write-only ──
    {
      const { context, page, errors, sent } = await open([{ id: 'a1', role: 'agent', text: includedModel, ts: T0 }]);
      const form = page.locator('#ck-thread form.ask-form.live');
      assert.match(await form.locator('.ask-note').innerText(), /Saved to Managed compute · Included model, not into the conversation/);
      await form.getByLabel('OpenRouter management key').fill('sk-or-v1-mgmt');
      await form.locator('.ask-submit').click();
      await page.waitForFunction(() => !document.querySelector('#ck-thread form.ask-form.live'));
      assert.deepEqual(sent.map((s) => s.path), ['/api/message-forms/save', '/api/tasks/t/signal']);
      assert.equal(JSON.parse(sent[0].body.form).save.path, '/api/settings/included-model');
      assert.deepEqual(sent[0].body.values, { key: 'sk-or-v1-mgmt' });
      assert.ok(!JSON.stringify(signals(sent)).includes('sk-or'), 'the secret is not in the reply');
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ── a refused save says why, keeps the form, and sends nothing ──
    {
      const { context, page, sent } = await open([{ id: 'a1', role: 'agent', text: secure, ts: T0 }]);
      await context.route('http://console.test/api/message-forms/save', (route) => route.fulfill({ status: 403, json: { error: 'denied: project:secret:write' } }));
      const form = page.locator('#ck-thread form.ask-form.live');
      await form.getByLabel('OpenAI API key').fill('sk-live-123');
      await form.locator('.ask-submit').click();
      await form.locator('.ask-error').waitFor();
      assert.match(await form.locator('.ask-error').innerText(), /^Not saved: You don’t have permission/);
      assert.equal(signals(sent).length, 0);
      await form.locator('.ask-submit:enabled:not([aria-disabled="true"])').waitFor(); // it can be tried again
      await context.close();
    }

    // ── forms that could leak a secret, or write outside settings, are not shown ──
    {
      const { context, page, errors, sent } = await open([
        { id: 'a1', role: 'agent', text: leaky, ts: T0 },
        { id: 'a2', role: 'agent', text: outside, ts: T0 + 1 },
        { id: 'a3', role: 'agent', text: leakyInstallation, ts: T0 + 2 },
      ]);
      assert.equal(await page.locator('#ck-thread form.ask-form').count(), 0);
      const problems = await page.locator('#ck-thread details.ask-form-problem > summary').allInnerTexts();
      assert.deepEqual(problems, ['This form would save a secret where it can be read back, so it was not shown.',
        'This form would change something outside settings, so it was not shown.',
        'This form would save a secret where it can be read back, so it was not shown.']);
      assert.equal(sent.length, 0);
      assert.deepEqual(errors, []);
      await context.close();
    }
    // ── a form stays answerable after the conversation moves on ──
    {
      const pace = `${fence({ label: 'First forecast', options: ['All at once', 'Gradually'] })}`;
      const history = () => [
        { id: 'a1', role: 'agent', text: `${secure}\n\n${pace}`, ts: T0 },
        { id: 'm1', role: 'user', author: 'user:u', text: 'Aren’t you going to use my Claude subscription?', ts: T0 + 1000 },
        { id: 'a2', role: 'agent', text: 'Yes — the key is only for the fallback.', ts: T0 + 2000 },
      ];
      const messages = history();
      const { context, page, errors, sent } = await open(messages);
      // A person spoke and the agent answered, yet neither form was answered: both stay live.
      assert.equal(await page.locator('#ck-thread form.ask-form.live').count(), 2, 'unanswered forms stay live');
      await page.locator('#ck-thread form.ask-form.live.quick button.ask-choice', { hasText: 'Gradually' }).click();
      await page.locator('#ck-thread .msg.user', { hasText: 'Gradually' }).waitFor();
      // The answer names the question it answers (the second form of a1).
      assert.deepEqual(signals(sent).map((s) => s.text), ['> Re: Question · form:a1:1\n\nGradually']);
      // The person sees their answer, compact, under a small Re: that opens the question.
      assert.equal(await page.locator('#ck-thread .msg.user .form-answer-ref').count(), 1);
      assert.ok(!(await page.locator('#ck-thread .msg.user', { hasText: 'Gradually' }).innerText()).includes('form:a1:1'), 'the id is the agent\'s');
      assert.equal(await page.locator('#ck-thread form.ask-form.live').count(), 1, 'only the answered form is read-only');
      assert.ok(await page.locator('#ck-thread form.ask-form.live input[data-secret]').isEnabled());
      if (shots) await page.screenshot({ path: `${shots}/form-after-conversation-moved-on.png` });
      assert.deepEqual(errors, []);
      await context.close();
      // Opened afresh, the conversation itself says which forms were answered: a
      // form answered in an earlier visit (or typed out) stays read-only.
      const again = await open([...history(),
        { id: 'm2', role: 'user', author: 'user:u', text: '> First forecast\n\nGradually', ts: T0 + 3000 },
        { id: 'a3', role: 'agent', text: deploy, ts: T0 + 4000 },
        { id: 'm3', role: 'user', author: 'user:u', text: '- Region: US East (us-east-1)\n- Deploy right away: No', ts: T0 + 5000 }]);
      assert.equal(await again.page.locator('#ck-thread form.ask-form').count(), 3);
      assert.deepEqual(await again.page.locator('#ck-thread form.ask-form.live').evaluateAll((forms) => forms.map((f) => f.querySelector('input[data-secret]') ? 'secret' : 'other')),
        ['secret'], 'the secure form is still open; the quick and deploy forms were answered');
      assert.deepEqual(again.errors, []);
      await again.context.close();
      // An answer as the server heads it: "Re: <what it asked>" (when, on hover) opens the question; the rest is the answer.
      const headed = await open([...history(), { id: 'm2', role: 'user', author: 'user:u',
        text: '> Re: Question · form:a1:1 · asked 16 Dec 08:01 UTC — First forecast\n\nGradually', ts: T0 + 3000 }]);
      const ref = headed.page.locator('#ck-thread .msg.user button.form-answer-ref');
      assert.match(await ref.innerText(), /^Re:\s*First forecast$/, 'Re: and what it asked');
      assert.equal(await ref.getAttribute('title'), 'Asked 16 Dec 08:01 UTC');
      assert.equal(await headed.page.locator('#ck-thread .msg.user', { hasText: 'Gradually' }).locator('.msg-text').innerText().then((t) => t.includes('Re: Question')), false);
      assert.equal(await headed.page.locator('#ck-thread form.ask-form.live').count(), 1, 'the form it names is answered, the secure one still live');
      if (shots) { await ref.scrollIntoViewIfNeeded(); await headed.page.screenshot({ path: `${shots}/form-answer-ref.png` }); }
      await ref.click();
      await headed.page.locator('#ck-thread .msg.msg-target[data-message-id="a1"]').waitFor();
      assert.deepEqual(headed.errors, []);
      await headed.context.close();
    }

    if (shots) for (const scheme of ['light', 'dark']) {
      const { context, page } = await open([{ id: 'm0', role: 'user', author: 'user:u', text: 'Deploy the site', ts: T0 },
        { id: 'a1', role: 'agent', text: deploy, ts: T0 + 1 }], scheme);
      await page.locator('#ck-thread form.ask-form.live').scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${shots}/form-${scheme}.png` });
      await context.close();
      for (const [name, text] of [['quick', quick], ['secret', secure]]) {
        const shot = await open([{ id: 'a1', role: 'agent', text, ts: T0 }], scheme);
        await shot.page.screenshot({ path: `${shots}/form-${name}-${scheme}.png` });
        await shot.context.close();
      }
    }
    console.log('Message forms in the console: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
