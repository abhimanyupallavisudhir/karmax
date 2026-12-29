import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { validateDeployment } from '../src/config/deployment.js';
import { CLOUD_WORLD_PROVIDERS } from '../src/domain/computer.js';
import { providerName } from '../src/world/connections.js';
import { ACCEPTANCE_POLICIES, CHECKOUT_DISCLOSURES, POLICY_EFFECTIVE_DATE, POLICY_SLUGS, POLICY_VERSION,
  assertPaidLaunchReady, assertPolicyAcceptance, launchConfig,
  policyDocument, policyVersions, publicLaunchInfo } from '../src/launch/legal.js';

const completeEnv = () => ({
  KARMAX_PAID_LAUNCH: '1', KARMAX_LEGAL_ENTITY_NAME: 'Configured Operator',
  KARMAX_LEGAL_ENTITY_COUNTRY: 'Configured Country', KARMAX_GOVERNING_LAW: 'Configured Law',
  KARMAX_LEGAL_NOTICE_ADDRESS: 'Configured Notice Address', KARMAX_LEGAL_EMAIL: 'legal@example.test',
  KARMAX_PRIVACY_EMAIL: 'privacy@example.test', KARMAX_SECURITY_EMAIL: 'security@example.test',
  KARMAX_INCIDENT_EMAIL: 'incident@example.test', KARMAX_DPA_EMAIL: 'dpa@example.test',
  KARMAX_BILLING_EMAIL: 'billing@example.test',
} as NodeJS.ProcessEnv);

describe('paid-launch policies', () => {
  it('routes every discoverable policy slug to one immutable versioned document', () => {
    const info = publicLaunchInfo({});
    expect(info.policies.map((policy) => policy.slug)).toEqual(POLICY_SLUGS);
    expect(POLICY_SLUGS).toEqual(['terms', 'acceptable-use', 'privacy', 'billing', 'subprocessors', 'security', 'data', 'dpa']);
    for (const slug of POLICY_SLUGS) {
      expect(policyDocument(slug)).toMatchObject({ slug, version: POLICY_VERSION });
      expect(policyDocument(slug)?.draftNotice).toMatch(/not legal advice/i);
    }
    expect(policyDocument('invented')).toBeUndefined();
  });

  it('drops the draft notice once paid checkout is open, for every later version too', () => {
    const open = { paidLaunch: true };
    expect(publicLaunchInfo({}, open).draftNotice).toBeUndefined();
    for (const slug of POLICY_SLUGS) expect(policyDocument(slug, {}, open)?.draftNotice).toBeUndefined();
    expect(publicLaunchInfo({ KARMAX_PAID_LAUNCH: '1' }).draftNotice).toBeUndefined();
    // An approval of some older version, stored before approvals were dropped, changes nothing.
    const legacy = { paidLaunch: true, founderReviewedPolicyVersion: 'an-earlier-version' } as never;
    expect(publicLaunchInfo({}, legacy).draftNotice).toBeUndefined();
    expect(publicLaunchInfo({}, { paidLaunch: false }).draftNotice).toMatch(/take effect when the operator opens paid checkout/);
  });

  it('requires an affirmative click on every current applicable version and appends evidence', async () => {
    expect(ACCEPTANCE_POLICIES.signup).toEqual(['terms', 'acceptable-use', 'privacy']);
    expect(ACCEPTANCE_POLICIES.checkout).toEqual(['terms', 'privacy', 'billing']);
    expect(() => assertPolicyAcceptance('signup', false, policyVersions('signup'))).toThrow(/affirmative/);
    expect(() => assertPolicyAcceptance('signup', true, { ...policyVersions('signup'), terms: 'stale' })).toThrow(/current terms/);
    const versions = assertPolicyAcceptance('signup', true, policyVersions('signup'));
    const store = (await Store.create(':memory:'));
    (await store.recordPolicyAcceptance({ userId: 'u1', email: 'a@example.test', context: 'signup', versions, acceptedAt: 10 }));
    (await store.recordPolicyAcceptance({ userId: 'u1', email: 'a@example.test', organizationId: 'org_1', context: 'checkout',
      versions: policyVersions('checkout'), acceptedAt: 20, checkoutRequestReference: 'request_1',
      checkoutSessionReference: 'cs_1', commercialTerms: { planId: 'team', monthlyBasePriceCents: 1900,
        monthlyAdditionalActiveUserPriceCents: 500, currency: 'usd', billingInterval: 'month', ...CHECKOUT_DISCLOSURES } }));
    expect((await store.policyAcceptances('u1'))).toMatchObject([
      { context: 'signup', versions, acceptedAt: 10 },
      { organizationId: 'org_1', context: 'checkout', versions: policyVersions('checkout'), acceptedAt: 20,
        checkoutRequestReference: 'request_1', checkoutSessionReference: 'cs_1', commercialTerms: {
          planId: 'team', monthlyBasePriceCents: 1900, monthlyAdditionalActiveUserPriceCents: 500,
          currency: 'usd', billingInterval: 'month', autoRenews: true,
        } },
    ]);
    (await store.close());
  });

  it('keeps all unresolved entity, jurisdiction, and contact facts behind a fail-closed checklist', () => {
    const empty = launchConfig({ KARMAX_PAID_LAUNCH: '1' });
    expect(empty.ready).toBe(false);
    expect(empty.missing).toContain('KARMAX_LEGAL_ENTITY_NAME');
    expect(empty.missing).toContain('KARMAX_GOVERNING_LAW');
    expect(publicLaunchInfo({ KARMAX_PAID_LAUNCH: '1' }).operator).toBeNull();
    expect(() => assertPaidLaunchReady({ KARMAX_PAID_LAUNCH: '1' })).toThrow(/launch checklist/);
    expect(launchConfig(completeEnv())).toMatchObject({ paidLaunch: true, ready: true, missing: [] });
    expect(() => validateDeployment({
      KARMAX_DEPLOYMENT: 'hosted', KARMAX_PUBLIC_URL: 'https://krmax.test',
      KARMAX_PREVIEW_ORIGIN: 'https://preview.krmax.test', KARMAX_AUTH_SECRET: 'x'.repeat(32),
      KARMAX_VAULT_KEY: 'x'.repeat(32), KARMAX_WORLD_REF_KEY: 'x'.repeat(32),
      KARMAX_DATABASE_URL: 'postgres://db/krmax', KARMAX_TEMPORAL_ADDRESS: 'temporal:7233',
      KARMAX_OBJECT_STORE: 's3', KARMAX_S3_ENDPOINT: 'https://objects.test', KARMAX_S3_BUCKET: 'krmax',
      KARMAX_S3_ACCESS_KEY_ID: 'key', KARMAX_S3_SECRET_ACCESS_KEY: 'secret',
      KARMAX_CLOUD_WORLD_PROVIDER: 'e2b', KARMAX_PAID_LAUNCH: '1',
    })).toThrow(/explicit launch checklist: KARMAX_LEGAL_ENTITY_NAME/);
  });

  it('publishes the central Free, Individual, and Team catalog exactly', () => {
    expect(publicLaunchInfo({}).pricingCatalog).toEqual([
      expect.objectContaining({ id: 'free', monthlyBasePriceCents: 0, maxMembers: 1,
        unlimitedProjects: true, maxActiveAgentRuns: 5, additionalActiveUserAgentRuns: 0,
        currency: 'usd', billingInterval: 'month' }),
      expect.objectContaining({ id: 'individual', monthlyBasePriceCents: 900, maxMembers: 1,
        unlimitedProjects: true, maxActiveAgentRuns: 10, additionalActiveUserAgentRuns: 0,
        currency: 'usd', billingInterval: 'month' }),
      expect.objectContaining({ id: 'team', monthlyBasePriceCents: 1900, includedActiveUsers: 1,
        monthlyAdditionalActiveUserPriceCents: 500, maxMembers: null, unlimitedProjects: true,
        maxActiveAgentRuns: 20, additionalActiveUserAgentRuns: 5,
        currency: 'usd', billingInterval: 'month' }),
    ]);
  });

  it('publishes configured public operator details without enabling checkout or claiming draft approval', () => {
    const stored = { paidLaunch: false, operatorName: 'Public Sole Trader', operatorCountry: 'United Kingdom',
      legalNoticeAddress: 'Approved public correspondence address' };
    const info = publicLaunchInfo({}, stored, 'Tavya');
    expect(info).toMatchObject({ paidLaunch: false, ready: false, operator: {
      name: stored.operatorName, country: stored.operatorCountry, legalNoticeAddress: stored.legalNoticeAddress,
    } });
    expect(info.draftNotice).toMatch(/take effect when the operator opens paid checkout/);
    expect(policyDocument('terms', {}, stored, 'Tavya')?.operator).toEqual(info.operator);
    expect(publicLaunchInfo({}, { operatorName: 'Incomplete' }).operator).toBeNull();
    expect(() => assertPaidLaunchReady({}, stored)).toThrow(/not enabled/);
  });

  it('discloses privacy grounds and complaints without claiming an unverified deletion schedule', () => {
    const privacy = JSON.stringify(policyDocument('privacy', {}, undefined, 'Tavya'));
    expect(privacy).toContain('performance of a contract');
    expect(privacy).toContain('legitimate interests');
    expect(privacy).toContain('withdraw it at any time');
    expect(privacy).toContain('https://ico.org.uk/make-a-complaint/');
    expect(privacy).not.toContain('krmax');
    const data = JSON.stringify(policyDocument('data'));
    expect(data).toContain('not an automatic purge');
    expect(data).toContain('applicable period or expiry criteria');
    expect(data).toContain('completed deletion requests reapplied');
    expect(JSON.stringify(policyDocument('terms'))).toContain('mandatory consumer rights');
    expect(JSON.stringify(policyDocument('security'))).not.toMatch(/this draft/i);
  });

  it('says how visits to the public site are counted (wiki features/site-analytics)', () => {
    const privacy = policyDocument('privacy', {}, undefined, 'Tavya')!;
    const visits = privacy.sections.flatMap((section) => section.bullets ?? []).find((bullet) => bullet.startsWith('Public site visits'));
    expect(visits).toContain('counted in aggregate (page, referring site and day) by Tavya itself, without cookies and without storing IP addresses');
    expect(visits).toContain('at most two days');
  });

  it('distinguishes operator subprocessors, customer destinations and retained copies', () => {
    const privacy = JSON.stringify(policyDocument('privacy', {}, undefined, 'Tavya'));
    expect(privacy).toContain('MCP');
    expect(privacy).toContain('not automatically an operator subprocessor');
    expect(privacy).toContain('Disconnecting an integration does not erase');
    expect(privacy).toContain('no service-wide promise');
    expect(privacy).toContain('does not replace those requirements');
    const providers = JSON.stringify(policyDocument('subprocessors'));
    for (const name of ['E2B', 'Daytona', 'one.com', 'Resend', 'Composio']) expect(providers).toContain(name);
    expect(providers).toContain('does not establish which region is in use');
    expect(providers).toContain('Publishing an updated list alone does not replace');
  });

  it('names Cloudflare R2 as the managed object store and no longer places objects on the VPS', () => {
    const bullets = policyDocument('subprocessors')!.sections.flatMap((section) => section.bullets ?? []);
    const r2 = bullets.find((bullet) => bullet.startsWith('Cloudflare'));
    expect(r2).toMatch(/R2/);
    expect(r2).toMatch(/EU jurisdiction/);
    expect(r2).toMatch(/checkpoints|workspace/i);
    expect(bullets.find((bullet) => bullet.startsWith('one.com'))).not.toMatch(/local objects/);
  });

  it('names Cloudflare Workers as the relay for resource saves, which data passes through but is not stored in', () => {
    const bullets = policyDocument('subprocessors')!.sections.flatMap((section) => section.bullets ?? []);
    const workers = bullets.find((bullet) => bullet.startsWith('Cloudflare (Workers)'));
    expect(workers).toMatch(/resource saves and reads/);
    expect(workers).toMatch(/encrypted before it leaves the sandbox/);
    expect(workers).toMatch(/outside the EU/);
    expect(workers).toMatch(/not stored there/);
  });

  it('names the database backups and agent mail routing in the Cloudflare bullet, in the owner-approved words (2026-10-10.1)', () => {
    const bullets = policyDocument('subprocessors')!.sections.flatMap((section) => section.bullets ?? []);
    const cloudflare = bullets.find((bullet) => bullet.startsWith('Cloudflare (R2'));
    expect(cloudflare).toContain('; and, in a separate bucket, encrypted backups of tavya’s databases (encrypted before upload; kept 31 days); '
      + 'and, for agent mailboxes, inbound email routing that delivers messages to tavya without storing them.');
    expect(cloudflare).toMatch(/^Cloudflare \(R2, Email Routing\) — /);
  });

  it('says how long older versions of data are kept, as a new policy version (2026-10-12.1)', () => {
    const retention = policyDocument('data')!.sections.find((section) => section.heading === 'Retention')!.paragraphs.join(' ');
    expect(retention).toContain('Older versions of project data in managed storage are deleted 30 days after a newer version replaces them, '
      + 'unless a task still uses them; data in a storage bucket an organization connects itself keeps every version.');
  });

  it('states how packs and managed compute are billed (2026-10-18.1)', () => {
    const billing = policyDocument('billing')!.sections.find((section) => section.heading === 'Packs and managed compute')!.paragraphs.join(' ');
    expect(billing).toContain('twice the provider’s list price');
    expect(billing).toContain('Unused compute of the month’s amount does not carry over to the next month and is not refunded.');
  });

  it('states compute holds, auto top-up and hibernation after spent compute, as a new policy version (2026-10-22.1, then .2)', () => {
    const billing = policyDocument('billing')!.sections.find((section) => section.heading === 'Packs and managed compute')!.paragraphs.join(' ');
    expect(billing).toContain('tavya sets aside the cost of its next 15 minutes from the compute left');
    expect(billing).toContain('What is set aside is not a charge');
    expect(billing).toContain('Work starts only if at least 5 minutes of its computer fit.');
    expect(billing).toContain('its turn is stopped and its computer paused with its files kept');
    expect(billing).toContain('Auto top-up is off unless an organization owner turns it on in Plan & billing');
    expect(billing).toContain('tavya buys a $10 pack as above, charged at once to the payment method saved for the subscription');
    expect(billing).toContain('never more in a calendar month than the monthly limit the owner set');
    expect(billing).toContain('lasts until used or 12 months after its payment, whichever comes first');
    expect(billing).toContain('If it is still used up 3 days later');
    expect(billing).toContain('files Git ignores (such as installed dependencies, build output and caches) and running processes are deleted and not restored');
    expect(JSON.stringify(policyDocument('billing'))).toContain('compute packs are charged when bought');
    // A changed disclosure is a new version: acceptance evidence names the text a person saw.
    expect(policyDocument('billing')!.version).toBe(POLICY_VERSION);
    expect(policyDocument('billing')!.effectiveDate).toBe(POLICY_EFFECTIVE_DATE);
  });

  it('says what the phone apps collect, and names FCM as a subprocessor (2026-11-17.1)', () => {
    const privacy = policyDocument('privacy')!;
    const apps = privacy.sections.find((section) => section.heading === 'Phone apps')!;
    const text = [...apps.paragraphs, ...(apps.bullets ?? [])].join(' ');
    expect(text).toContain('stores the device’s push token');
    expect(text).toContain('tavya keeps no audio');
    expect(text).toContain('never your password');
    expect(JSON.stringify(policyDocument('subprocessors'))).toContain('Google (Firebase Cloud Messaging)');
  });

  it('says where dictation without a recognizer sends the audio, and that tavya keeps none, as a new policy version (2026-11-28.1)', () => {
    const privacy = policyDocument('privacy')!;
    const dictation = privacy.sections.find((section) => section.heading === 'Dictation')!.paragraphs.join(' ');
    expect(dictation).toContain('through OpenRouter to AssemblyAI');
    expect(dictation).toContain('tavya does not store the audio');
    const openRouter = (policyDocument('subprocessors')!.sections.flatMap((section) => section.bullets ?? [])).find((bullet) => bullet.startsWith('OpenRouter'))!;
    expect(openRouter).toContain('the audio of dictated phrases');
    expect(privacy.version).toBe(POLICY_VERSION);
  });

  it('charges computers at twice list and everything else at what tavya pays plus fees, (2026-12-15.1)', () => {
    const billing = policyDocument('billing')!.sections.find((section) => section.heading === 'Packs and managed compute')!.paragraphs.join(' ');
    expect(billing).toContain('Managed computers are charged against the month’s amount at twice the provider’s list price');
    expect(billing).toContain('the images, video, speech, dictation and paid app tools they buy through tavya. These are charged at what tavya pays for them: '
      + 'the provider’s charge as it reports it, plus the fees tavya pays to buy it (OpenRouter’s 5.5%) and to take payment for credit (10%): '
      + '1.17× what OpenRouter charged, 1.11× what other providers charged.');
    expect(billing).not.toContain('twice what the model’s provider charged');
    expect(policyDocument('billing')!.version).toBe(POLICY_VERSION);
  });

  it('says Android dictation goes to tavya\'s transcription, in the browser and the app (2026-12-10.1)', () => {
    const privacy = policyDocument('privacy')!;
    const dictation = privacy.sections.find((section) => section.heading === 'Dictation')!.paragraphs.join(' ');
    expect(dictation).toContain('On Android (in any browser and in the tavya app)');
    expect(dictation).toContain('the browser’s or phone’s own recognizer takes over');
    const apps = privacy.sections.find((section) => section.heading === 'Phone apps')!.bullets!.join(' ');
    expect(apps).toContain('On Android the app records and tavya transcribes');
    expect(apps).toContain('tavya keeps no audio');
    expect(privacy.version).toBe(POLICY_VERSION);
  });

  // Simple permissions (#1796): agents act freely; only using a sign-in in your own Chrome asks, once per site (2026-12-27.2).
  it('says agents act freely and only a site you are signed in to asks, once, lent to all your tasks (2026-12-27.2)', () => {
    const privacy = policyDocument('privacy')!;
    const found = privacy.sections.find((entry) => entry.heading === 'Browser extension')!;
    const text = [...found.paragraphs, ...(found.bullets ?? [])].join(' ');
    expect(text).toContain('the extension checks whether your browser holds sign-in data for it');
    expect(text).toContain('it asks you once (or your Authorizer, an agent you set up to decide for you); a yes lends that site to all your tasks until you revoke it');
    expect(text).toContain('Signing in to a site with another account (“Sign in with Google” and the like) asks once for that site too');
    expect(text).toContain('Sites holding no sign-in data open without asking');
    expect(text).toContain('agents act on it as you would, without asking first');
    expect(text).toContain('A card from tavya pays only through a payment you approve (a spend request)');
    expect(text).not.toMatch(/Ask me first|once per checkout|Actions on ordinary sites|Profile → Autonomy/);
    expect(privacy.version).toBe('2026-12-29.1');
  });

  it('says what the browser extension reads, keeps and asks first (2026-12-04.1)', () => {
    const privacy = policyDocument('privacy')!;
    const found = privacy.sections.find((entry) => entry.heading === 'Browser extension')!;
    const text = [...found.paragraphs, ...(found.bullets ?? [])].join(' ');
    expect(text).toContain('cannot read your other tabs, your history, bookmarks or saved passwords');
    expect(text).toContain('it learns only whether there are any, for a site an agent opens');
    expect(text).toContain('without the pages’ contents or what was typed');
    expect(text).toContain('tavya itself is never open to agents');
    expect(privacy.version).toBe(POLICY_VERSION);
  });

  it('says what giving a site’s sign-in copies, who can read it and how it is taken back, as a new policy version (2026-12-04.2)', () => {
    const privacy = policyDocument('privacy')!;
    const found = privacy.sections.find((entry) => entry.heading === 'Browser extension')!;
    const text = [...found.paragraphs, ...(found.bullets ?? [])].join(' ');
    expect(text).toContain('copies them only for one site’s sign-in at the moment you give it');
    expect(text).toContain('only that site’s cookies and the storage of the page you are on, and gives the permission back at once');
    expect(text).toContain('encrypted in your browser to a key that only that task’s computer holds');
    expect(text).toContain('tavya stores and passes on only the encrypted copy and cannot read it');
    expect(text).toContain('For all your tasks, it is kept like your other saved passwords, encrypted by tavya');
    expect(text).toContain('which also signs the task’s browser out of that site');
    expect(text).toContain('the task’s computer can read what its browser holds');
    expect(privacy.version).toBe(POLICY_VERSION);
  });

  it('says what camera backup reads and sends, only when it is turned on (2026-12-14.1)', () => {
    const privacy = policyDocument('privacy')!;
    const found = privacy.sections.find((entry) => entry.heading === 'Phone apps')!;
    const phones = [...found.paragraphs, ...(found.bullets ?? [])].join(' ');
    expect(phones).toContain('Camera backup: only when you turn it on');
    expect(phones).toContain('the originals of new photos and videos');
    expect(phones).toContain('in the background');
    expect(phones).toContain('Deleting a photo on the phone does not delete it from tavya');
    expect(phones).not.toContain('do not read your contacts, location or photos');
    expect(phones).toContain('read your photos only for Camera backup');
    // Camera backup (written as 2026-12-14.1) and Keep on this device (2026-12-09.1) came after 2026-12-15.1 shipped; master shipped
    // 2026-12-17.1 (the browser extension's open sites) without them, so they need a version of their own.
    expect(POLICY_VERSION).toBe('2026-12-29.1');
  });

  it('says the extension types a saved login only on its own site, keeps nothing of it, and only logins you could see yourself (2026-12-20.1)', () => {
    const privacy = policyDocument('privacy')!;
    const found = privacy.sections.find((entry) => entry.heading === 'Browser extension')!;
    const text = [...found.paragraphs, ...(found.bullets ?? [])].join(' ');
    expect(text).toContain('Typing a saved login');
    expect(text).toContain('only if the field’s own page is on that login’s site, keeps the field masked, and keeps nothing of it');
    expect(text).toContain('Only logins you could see yourself are typed into your browser');
    expect(text).toContain('The value is not given to the agent’s model');
    expect(text).not.toContain('never sees');
    expect(privacy.version).toBe('2026-12-29.1');
  });

  // Codes from texts (wiki features/sms-codes, #1855/#1858): a phone forwards texted one-time codes; only the code is kept (2026-12-29.1).
  it('says what codes from texts send and keep, only when a phone is added (2026-12-29.1)', () => {
    const privacy = policyDocument('privacy')!;
    const found = privacy.sections.find((entry) => entry.heading === 'Phone apps')!;
    const phones = [...found.paragraphs, ...(found.bullets ?? [])].join(' ');
    expect(phones).toContain('Codes from texts: only when you add a phone under Profile → Agents → Codes from your phone');
    expect(phones).toContain('a Shortcut automation you make sends tavya the texts that contain the word “code”');
    expect(phones).toContain('keeps every other text on the phone');
    expect(phones).toContain('tavya keeps only a one-time code found in such a text, and only while one of your tasks is asking you for a code');
    expect(phones).toContain('the rest of the text is dropped without being stored');
    expect(phones).toContain('read your texts only for codes from texts when you turn it on');
    expect(privacy.version).toBe('2026-12-29.1');
  });

  // Announcements (wiki features/announcements): a rare service message to existing users, with an opt-out in every one (2026-12-27.3).
  it('says service announcements rely on legitimate interests, carry an unsubscribe and are not a newsletter (2026-12-27.3)', () => {
    const privacy = policyDocument('privacy')!;
    const text = privacy.sections.find((entry) => entry.heading === 'Lawful bases and required information')!.paragraphs.join(' ');
    expect(text).toContain('Service announcements: rarely');
    expect(text).toContain('one-click unsubscribe link, and Profile → Notifications → Product news turns them off');
    expect(text).toContain('A regular newsletter, or anyone else’s marketing, is not sent on this basis');
    expect(text).toContain('not blanket consent to optional tracking or marketing');
    expect(privacy.version).toBe('2026-12-29.1');
  });

  // #1764 showed what blind use does not stop; the policy says so instead of promising the agent never sees a value (2026-12-27.1).
  it('says saved logins are typed by tavya and not given to the model, and names what blind use does not stop (2026-12-27.1)', () => {
    const privacy = policyDocument('privacy')!;
    const text = privacy.sections.find((entry) => entry.heading === 'Saved passwords and keys')!.paragraphs.join(' ');
    expect(text).toContain('tavya, not the agent, types the value into the page, and only on that login’s own site (never on a domain many people’s sites share, such as github.io)');
    expect(text).toContain('The value is not given to the agent’s model');
    expect(text).toContain('it does not stop an agent that sets out to get it');
    expect(text).toContain('could in principle reach that browser’s debugging port and read the value from the page');
    expect(text).toContain('set on the agent’s computer, where its commands can read it');
    expect(privacy.sections.flatMap((entry) => [...entry.paragraphs, ...(entry.bullets ?? [])]).join(' ')).not.toMatch(/agent never sees|never sees the value/);
  });

  // The owner, 2026-12-23: tavya must not require zero data retention; an organization may (Settings → Agents).
  it('says tavya\'s key avoids providers that train on prompts, and only an organization that turns on Zero data retention gets providers that keep nothing (2026-12-23.1)', () => {
    const openRouter = policyDocument('subprocessors')!.sections.flatMap((entry) => [...entry.paragraphs, ...(entry.bullets ?? [])])
      .find((text) => text.startsWith('OpenRouter —'))!;
    expect(openRouter).toContain('only to providers that OpenRouter lists as not training on prompts');
    expect(openRouter).toContain('An organization that turns on Zero data retention (Settings → Agents) limits every OpenRouter request made for it');
    expect(openRouter).not.toContain('On tavya’s key (the included model, or another OpenRouter model run on an organization’s compute), only to providers that OpenRouter lists as retaining no prompts');
    const dictation = policyDocument('privacy')!.sections.find((entry) => entry.heading === 'Dictation')!.paragraphs.join(' ');
    expect(dictation).toContain('asking for providers that train on none of it (and, where the organization turned on Zero data retention, that keep none of it)');
    expect(policyDocument('subprocessors')!.version).toBe('2026-12-29.1');
  });

  it('says what the desktop app and the apps’ offline copies keep, and names GitHub for desktop downloads (2026-11-28.2)', () => {
    const privacy = policyDocument('privacy')!;
    const section = (heading: string) => {
      const found = privacy.sections.find((entry) => entry.heading === heading)!;
      return [...found.paragraphs, ...(found.bullets ?? [])].join(' ');
    };
    const phones = section('Phone apps');
    expect(phones).toContain('Keep on this device');
    // The cache of opened files (2026-12-09.1): said, and tavya is not told of it either.
    expect(phones).toContain('Files you open in Files are also kept there, as a cache');
    expect(phones).toContain('which files you keep or have opened');
    expect(phones).toContain('never included in the phone’s backups');
    expect(phones).toContain('deleted when you sign out');
    expect(phones).toContain('tavya is not told which files you keep');
    expect(phones).toContain('until you upload or discard it');
    const desktop = section('Desktop app');
    expect(desktop).toContain('over the app’s own connection to tavya');
    expect(desktop).toContain('the computer’s keychain');
    expect(desktop).toContain('GitHub');
    expect(desktop).toContain('no advertising, analytics or crash-reporting code');
    expect(desktop).toContain('Keep on this device');
    expect(desktop).toContain('a cache of files you open in Files');
    expect(desktop).not.toContain('read-only');
    // Browsing through the person's computer (2026-12-03.1): what it does, and what tavya keeps of it.
    expect(desktop).toContain('so the sites they visit see your computer’s IP address');
    expect(desktop).toContain('never your home network unless you name a device on it');
    expect(desktop).toContain('which task reached which host name');
    expect(desktop).toContain('never the addresses of pages or what they contain');
    expect(desktop).toContain('until you upload or discard it');
    // tavya in Finder and File Explorer, Windows and the Microsoft Store (2026-12-18.2).
    expect(desktop).toContain('Mac, Windows and Linux');
    expect(desktop).toContain('only for a project you add there');
    expect(desktop).toContain('can open only that project’s files');
    expect(desktop).toContain('never deletes an edit that has not uploaded yet');
    expect(desktop).toContain('updated by the Microsoft Store instead');
    const github = (policyDocument('subprocessors')!.sections.flatMap((entry) => entry.bullets ?? [])).find((bullet) => bullet.startsWith('GitHub'))!;
    expect(github).toContain('the desktop app’s installers and updates');
    expect(github).toContain('IP address');
    expect(privacy.version).toBe(POLICY_VERSION);
  });

  it('states the free trial and the included model, as a new policy version (2026-11-06.1)', () => {
    const billing = policyDocument('billing')!.sections.find((section) => section.heading === 'Packs and managed compute')!.paragraphs.join(' ');
    expect(billing).toContain('a new organization gets a free trial of $5 of managed compute, usable for its first 14 days, once per person');
    expect(billing).toContain('does not renew and expires unused at its end');
    expect(billing).toContain('the included model, where tavya offers one');
    expect(JSON.stringify(policyDocument('subprocessors'))).toContain('OpenRouter — prompts');
  });

  it('names packs by what they give, and bills seats and packs bought beside a gift like a paid plan (2026-11-02.1)', () => {
    const billing = policyDocument('billing')!.sections.find((section) => section.heading === 'Packs and managed compute')!.paragraphs.join(' ');
    expect(billing).toContain('100 GB packs (100 GB more storage each) add to the storage, billed monthly with the subscription');
    expect(billing).toContain('A gifted Team covers the seats gifted with it; its owner can buy more seats');
    expect(billing).toContain('Removing the last seat or pack from that subscription ends it at the end of the period paid for.');
  });

  it('makes $10 packs one-time prepaid credit priced before tax, charges seat and storage changes at once, and names Paddle (2026-12-05.1)', () => {
    const document = policyDocument('billing')!;
    const billing = document.sections.find((section) => section.heading === 'Packs and managed compute')!.paragraphs.join(' ');
    expect(billing).toContain('$10 of managed compute for $10 plus any tax, bought once and charged at once');
    expect(billing).toContain('Compute from packs is used after the month’s amount, packs bought earlier first');
    expect(billing).toContain('compute still in a pack 12 months after its payment expires');
    expect(billing).toContain('Nothing is bought without an owner’s confirmation or auto top-up');
    expect(billing).toContain('Compute top-ups bought before 5 December 2026 last until used.');
    expect(billing).toContain('Monthly compute packs sold before that date stay until the subscription’s next renewal after it; they are removed before that renewal without charge');
    expect(billing).toContain('Adding a seat or a storage pack, or changing the plan, is charged at once for the rest of the current period (prorated)');
    const all = JSON.stringify(document);
    expect(all).toContain('Every price tavya shows is before tax');
    expect(all).toContain('Payments are handled by Paddle, and bank statements and card confirmations may show “Paddle”.');
    expect(all).toContain('continues for 7 days, then stops until it is paid; compute packs already bought are not affected');
  });

  // AWS and Google Cloud ran managed compute from 2026-10-20 without being
  // listed (found 2026-10-29): every cloud a task can run on is named.
  it('names every cloud provider a task world can run on as a subprocessor', () => {
    const subprocessors = JSON.stringify(policyDocument('subprocessors'));
    for (const provider of CLOUD_WORLD_PROVIDERS) expect(subprocessors).toContain(providerName(provider));
  });

  it('incorporates a scoped processing addendum without claiming execution or launch approval', () => {
    const dpa = policyDocument('dpa')!;
    expect(dpa.title).toBe('Data Processing Addendum');
    const text = JSON.stringify(dpa);
    for (const obligation of ['documented', 'confidentiality', 'Subprocessors', 'International',
      'without undue delay', 'return or delete', 'audits and inspections', 'its subprocessor']) {
      expect(text).toContain(obligation);
    }
    expect(text).toContain('not limited to sensitive or regulated-sector data');
    expect(text).toContain('not itself an executed international-transfer instrument');
    expect(JSON.stringify(policyDocument('terms'))).not.toMatch(/founder review|operator-approval/);
    expect(text).not.toMatch(/operator-approval gate/);
    expect(JSON.stringify(policyDocument('terms'))).toContain('Data Processing Addendum linked with these Terms');
    expect(JSON.stringify(policyDocument('terms'))).not.toContain('support, and improve');
    // A new policy version never closes checkout: there is no per-version approval.
    expect(launchConfig({ ...completeEnv(), KARMAX_FOUNDER_REVIEWED_POLICY_VERSION: '2026-09-24' }))
      .toMatchObject({ ready: true, missing: [] });
    expect(() => assertPolicyAcceptance('signup', true, { ...policyVersions('signup'), terms: '2026-09-24' }))
      .toThrow(/current terms/);
  });
});
