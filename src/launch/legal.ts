/**
 * Launch-policy source of truth.
 *
 * This copy is a draft until the operator opens paid checkout, and is not legal
 * advice. Keep the version beside the text: acceptance evidence is useful only when it can be
 * tied to the exact disclosure a person saw.
 */
import { COMPUTE_PACK, COMPUTE_PRICE_MULTIPLIER, COMPUTE_TERMS, COMPUTE_TRIAL, HOSTED_PLANS, passThroughMultiplier, PAYMENT_FEE_SHARE,
  PROVIDER_PURCHASE_FEE, STORAGE_PACK } from '../domain/entitlements.js';
import { DEFAULT_SITE_NAME } from '../domain/brand.js';

export const POLICY_VERSION = '2026-12-29.1';
export const POLICY_EFFECTIVE_DATE = 'December 29, 2026';
export const POLICY_DRAFT_NOTICE = 'Launch draft: these terms take effect when the operator opens paid checkout. Not legal advice or a statement of completed legal review.';

export type PolicySlug = 'terms' | 'acceptable-use' | 'privacy' | 'billing' | 'subprocessors' | 'security' | 'data' | 'dpa';
export type AcceptanceContext = 'signup' | 'checkout';

export interface PolicyDocument {
  slug: PolicySlug;
  title: string;
  summary: string;
  version: string;
  effectiveDate: string;
  sections: Array<{ heading: string; paragraphs: string[]; bullets?: string[] }>;
}

/** Cents as the terms write money: $10, $2.50. */
const dollars = (cents: number) => `$${cents % 100 ? (cents / 100).toFixed(2) : cents / 100}`;
const pack = dollars(COMPUTE_PACK.priceCents);
const packCredit = dollars(COMPUTE_PACK.creditMicros / 10_000);
/** A share as the terms write it: 5.5%, 10%. */
const percent = (share: number) => `${Math.round(share * 1000) / 10}%`;
/** A multiplier as the terms write it: 1.17×. */
const times = (multiplier: number) => `${Math.round(multiplier * 100) / 100}×`;
const gb = (bytes: number) => `${Math.round(bytes / 1024 ** 3)} GB`;

const docs: Record<PolicySlug, Omit<PolicyDocument, 'version' | 'effectiveDate'>> = {
  terms: {
    slug: 'terms', title: 'Terms of Service', summary: 'The agreement for using tavya and its hosted agent-orchestration service.',
    sections: [
      { heading: 'Agreement and operator', paragraphs: [
        'These Terms are an initial launch draft between you and the service operator identified in the launch configuration. Do not publish paid checkout until that identity and the governing-law fields are completed.',
        'By creating an account or buying a subscription, you affirmatively accept the versions shown at that action. If you use tavya for an organization, you represent that you may accept for it.',
        'Where the operator processes personal data on your behalf as a processor, the Data Processing Addendum linked with these Terms forms part of the agreement. It takes precedence over conflicting provisions of these Terms for that processing. It is not a certification that your particular use complies with data protection law.',
      ] },
      { heading: 'The service', paragraphs: [
        'tavya coordinates AI agents, repositories, isolated workspaces, credentials, approvals, and related project records. Outputs can be incomplete or wrong. You remain responsible for reviewing work and choosing permissions, budgets, and deployment targets.',
        'Third-party services remain governed by their own terms. Availability can change when a repository host, model provider, cloud-workspace provider, payment provider, or customer-supplied integration changes or is unavailable.',
      ] },
      { heading: 'Your content and instructions', paragraphs: [
        'You retain rights in content you submit. You authorize the operator and applicable subprocessors to host, copy, transmit, and process it to provide, secure and support the service on your documented instructions. This does not authorize training general-purpose models on your private workspace content.',
        'You are responsible for having rights to repositories, prompts, data, credentials, and instructions you connect, and for configuring agent access appropriately.',
      ] },
      { heading: 'Accounts, suspension, and termination', paragraphs: [
        'Keep account credentials secure and promptly report suspected compromise. The operator may limit or suspend access to protect the service, comply with law, address nonpayment, or investigate material violations of these Terms or the Acceptable Use Policy.',
        'An organization owner may cancel a paid subscription online from Organization settings → Plan & billing. Cancellation stops the next renewal; access continues through the paid period unless a refund or immediate termination is stated. Account deletion is a separate request described in Data controls.',
      ] },
      { heading: 'Disclaimers and unresolved legal terms', paragraphs: [
        'To the extent permitted by the law selected in the completed launch configuration, the service is provided as available and without promises not expressly made here. No compliance certification is claimed by this draft.',
        'Nothing in these Terms excludes mandatory consumer rights, liability for fraud or fraudulent misrepresentation, or liability for death or personal injury caused by negligence where that liability cannot lawfully be excluded. Any choice of governing law or courts is subject to the protections and courts available to consumers under mandatory applicable law.',
        'The launch checklist fails closed on the contracting entity, governing law, legal-notice address and contacts. Billing provider configuration is validated separately by the canonical organization subscription service. This draft does not invent a liability cap or dispute forum; qualified counsel should decide whether the final terms require those or other additions, which must ship as a new version.',
      ] },
    ],
  },
  'acceptable-use': {
    slug: 'acceptable-use', title: 'Acceptable Use Policy', summary: 'Safety boundaries for people, agents, repositories, credentials, and spending.',
    sections: [
      { heading: 'Use systems only with authority', paragraphs: ['Do not use tavya or an agent to access, test, alter, disrupt, purchase from, or communicate with systems or people unless you have authority to do so.'], bullets: [
        'No credential theft, phishing, malware, destructive payloads, or bypassing access controls.',
        'No unlawful surveillance, exploitation, harassment, fraud, or deceptive impersonation.',
        'No unauthorized vulnerability testing, spam, denial of service, or attempts to evade provider safeguards.',
        'No content or activity that violates applicable law or another person’s rights.',
      ] },
      { heading: 'Agent permissions and spend', paragraphs: [
        'Use the least access and spending authority reasonably needed. Review irreversible or high-impact actions and do not use approval limits to conceal or split a prohibited transaction.',
        'You must monitor autonomous work and promptly stop activity that behaves unexpectedly. The operator may preserve relevant audit records and suspend activity while investigating credible abuse or security reports.',
      ] },
      { heading: 'Reporting', paragraphs: ['Report suspected abuse through the security/contact page. Good-faith security research must follow the disclosure instructions there.'] },
    ],
  },
  privacy: {
    slug: 'privacy', title: 'Privacy Policy', summary: 'What tavya processes, why, where providers fit, and the choices available to you.',
    sections: [
      { heading: 'Roles and data categories', paragraphs: [
        'For account, authentication, support, product telemetry, and billing records, the configured service operator generally determines why and how data is processed.',
        'For repository, prompt, task, workspace, credential, and output data a customer submits under a controller/processor relationship, the customer determines the purpose and the operator processes that data on its behalf. The Data Processing Addendum applies to that processing, including where the customer is itself a processor for another controller. Roles depend on the actual processing, not just whose API key is used.',
      ], bullets: [
        'Account data: name, email, login providers, memberships, preferences, sessions, and security events.',
        'Billing data: plan, price, renewal state, payment-provider customer/subscription references, acceptance evidence, refunds, and support history. The checkout payment provider handles subscription card details; tavya does not store full subscription payment-card numbers.',
        'Customer workspace data: repository files and metadata, prompts, tasks, messages, outputs, environment state, attachments, connected-service data, and audit events.',
        'Public site visits: visits to the public pages and the sign-in page are counted in aggregate (page, referring site and day) by tavya itself, without cookies and without storing IP addresses or other identifiers. To count a visitor once a day, a one-way code made from the address and browser under a key that changes every day is kept for at most two days, then deleted with that key.',
      ] },
      { heading: 'How data is used', paragraphs: ['Data is used to provide and secure the service, execute customer instructions, authenticate users, administer subscriptions, respond to support and legal requests, prevent abuse, and maintain reliable operations. This draft does not authorize selling personal data or using private customer repository/workspace content to train general-purpose models.'] },
      { heading: 'Lawful bases and required information', paragraphs: [
        'Where the operator acts as controller under UK data protection law, account administration and providing a service you request rely on performance of a contract or steps you ask us to take before a contract. Tax, accounting and responses to binding legal requirements rely on compliance with legal obligations.',
        'Security, fraud prevention, service reliability and administration of business-customer contacts rely on legitimate interests in protecting the service and communicating with customers, balanced against individuals’ rights. Where an activity instead requires consent, we must ask separately before starting it; accepting these Terms or this Privacy Policy is not blanket consent to optional tracking or marketing.',
        'Service announcements: rarely, the operator may email people who have a tavya account about tavya itself, such as an invitation to test a new app, and show the same message as a banner in the console. This relies on legitimate interests in telling existing users about the service they use (for email, the rule that lets a service write to its existing customers about its own similar services). Every such email has a one-click unsubscribe link, and Profile → Notifications → Product news turns them off; turning it off stops both the emails and the banners. A regular newsletter, or anyone else’s marketing, is not sent on this basis: it would need your separate consent.',
        'Authentication and necessary account or billing information are required to provide the corresponding service. If you do not provide them, we may be unable to create your account, supply a paid subscription or resolve a support request. Optional integrations and their credentials are not required unless you choose to use those integrations.',
      ] },
      { heading: 'Sources of information', paragraphs: [
        'We receive information from you, your organization’s administrators and invited members, and the identity, repository, model and other services that you authorize us to connect. Those services may supply profile identifiers, access permissions and the records requested by your tasks. Payment providers supply subscription and transaction status. Service operation also generates security and diagnostic records.',
      ] },
      { heading: 'Model keys and usage modes', paragraphs: [
        'With bring-your-own-key (BYOK), tavya stores the customer-supplied secret in its encrypted credential system and sends selected prompts, context, and files to the model provider the customer chose. Charges and provider data terms belong to that customer account.',
        'With a customer-connected OpenAI, Anthropic, or other subscription login, tavya operates the provider client under that customer connection. With managed usage, the operator supplies the provider account and the provider acts as an applicable subprocessor. The UI must identify the active rail; no mode prevents the chosen provider from receiving the content needed for the request.',
      ] },
      { heading: 'Sharing, transfers, and retention', paragraphs: [
        'Data is shared with subprocessors only for the service functions described on the Subprocessor list, with customer-selected integrations, when a customer directs, or when legally required. Providers may process data in the regions described by their own service terms and the applicable DPA.',
        'There is no service-wide promise that all data stays in the UK or EEA. Model calls, sandbox execution and connected services may involve other countries. Where the operator is responsible for a restricted transfer, it must use an applicable adequacy decision or appropriate transfer safeguards; a customer instruction or a warning about overseas processing does not replace those requirements. Contact the privacy address for the safeguards applicable to an operator-arranged transfer and how to obtain a copy.',
        'Retention, export, deletion, and backup behavior are described on Data controls. Contact the configured privacy address for access, correction, portability, objection, restriction, or other applicable privacy requests.',
      ] },
      { heading: 'Customer-connected services and MCP', paragraphs: [
        'When you connect a repository, model account, MCP server or other integration, your authorized tasks may send it tool arguments, files, prompts or other selected information and receive information in return. Review the destination, its permissions and its own terms before allowing access. A connection is not permission for unrelated actions.',
        'A service you independently engage is not automatically an operator subprocessor merely because tavya can connect to it. Conversely, a provider engaged by the operator to deliver the service remains its responsibility even when you choose it from a menu. Any intermediary used by the operator to broker a connection must also be accounted for.',
        'Information returned by an integration may be retained in tavya tasks, conversations, logs or artifacts under Data controls. Disconnecting an integration does not erase those copies or records already held by the destination. The operator remains responsible for its own copies and for processing within its role; it cannot promise deletion from every independent service.',
      ] },
      { heading: 'Saved passwords and keys', paragraphs: [
        'When an agent uses a login from your tavya vault without seeing it, tavya, not the agent, types the value into the page, and only on that login’s own site (never on a domain many people’s sites share, such as github.io). The value is not given to the agent’s model: tavya removes it from what the agent’s browser tools return, keeps the field masked in screenshots, and refuses the agent’s scripts on that page while the value is there.',
        'This keeps the value out of the agent’s conversation and the model provider’s records; it does not stop an agent that sets out to get it. An agent has a command line on the same computer as its browser, and with it could in principle reach that browser’s debugging port and read the value from the page. A key, SSH key or .env file used without being shown is set on the agent’s computer, where its commands can read it. A value you let an agent see is sent to its model like any other text.',
      ] },
      { heading: 'Phone apps', paragraphs: [
        'The tavya apps for Android and iOS show the same console as the website and handle the same data. In addition:',
      ], bullets: [
        'Push notifications: only when you turn on “Push to this device”, the app registers with Firebase Cloud Messaging (Google; on iPhone and iPad through Apple’s Push Notification service), and tavya stores the device’s push token with your account, a device name and when it last received a notification. A notification carries a task title or notice subject, a short status and the page it opens; Google and Apple deliver it to the phone and can read it. Turning push off, signing out of the app or removing the device in Profile deletes the token.',
        'Dictation: on iOS the microphone button uses Apple’s speech recognizer, which may process audio on the device or on Apple’s servers under Apple’s terms; only the resulting text, which you can edit before sending, reaches tavya. On Android the app records and tavya transcribes, as described under Dictation (Google’s recognizer only when tavya’s cannot be used). tavya keeps no audio.',
        'Sign-in: you sign in in the phone’s browser. The app receives a single-use code, never your password, and keeps an ordinary session, listed under Profile → Apps and tokens, where you can sign it out.',
        'Share to tavya: text, links and files you share to the app from another app are copied into the app’s private storage on the phone until it opens them in a new task form (or a task’s message box), where files upload as attachments as soon as it opens, as files you attach yourself do. The phone’s copies are then deleted; a share the app never opens is deleted after a day. The iPhone and iPad share extension sends nothing over the network itself.',
        'Siri and Shortcuts (iPhone and iPad): when you ask tavya through Siri or a shortcut, Apple’s Siri turns your speech into text under Apple’s terms, and the app sends that text to tavya as an Ask, as if you had typed it. A reply that arrives within a few seconds, and the number and titles of the tasks waiting on you when you ask “What’s for me”, are handed back to Siri to show or read aloud.',
        'Keep on this device: files and folders you choose to keep in Files are downloaded into the app’s own storage on the phone, which is never included in the phone’s backups, so that you can read them without a connection. Files you open in Files are also kept there, as a cache, until the space is needed, the limit you set is reached or you clear it. tavya is not told which files you keep or have opened: the app asks tavya now and then whether they have changed and downloads newer versions of the files you keep. The copies are deleted when you sign out of the app, sign in as someone else or remove them from the device. If you edit a text file while offline, the edit is kept in the app’s storage, also outside backups, until it uploads when you are next online; it stays there after you sign out, never uploaded as anyone else, until you upload or discard it. While you are signed in, the app also keeps its last copy of the console’s own pages, so that it can open without a connection.',
        'Camera backup: only when you turn it on in Files, and after you allow the app to see your photos (all of them, or only those you choose), the app uploads the originals of new photos and videos (and, if you choose, those already on the phone; on Android, by default only those in the camera’s folder) to the project you pick, as files in its Camera folder, including what the files themselves hold, such as when and where a photo was taken. It does this in the background too, whether or not the app is open, on Wi-Fi only unless you allow mobile data. The app keeps a record on the phone of what it has uploaded (outside the phone’s backups), so that nothing is uploaded twice; an edited photo uploads as a new version of its file. Deleting a photo on the phone does not delete it from tavya. Turning Camera backup off stops it; signing in as someone else turns it off and deletes the record.',
        'Codes from texts: only when you add a phone under Profile → Agents → Codes from your phone. On an iPhone, a Shortcut automation you make sends tavya the texts that contain the word “code”; the Android app, where it can, sends each incoming text that names a code and contains a digit, with its sender, and keeps every other text on the phone. tavya keeps only a one-time code found in such a text, and only while one of your tasks is asking you for a code: it becomes your answer to that question (or is offered on those questions for ten minutes), and the rest of the text is dropped without being stored. The phone’s link can only send texts to tavya; removing the phone stops it. You still receive every text as usual.',
        'Outside the app: so that Siri, the share extension and the Android widget can act as you, the app keeps a sign-in token on the phone, encrypted by the phone’s Keychain or Keystore; signing out of the app deletes it, and so does signing the app out in Profile → Apps and tokens. On Android nothing the app keeps goes into Google’s backups or moves to a new phone. The Android home-screen widget shows how many tasks are waiting on you; to keep it current, tavya sends the phone a push without any content next to each notification.',
        'The apps contain no advertising or analytics code, sell nothing, do not read your contacts or location, read your texts only for codes from texts when you turn it on, and read your photos only for Camera backup when you turn it on; other files reach tavya only when you attach them or share them to the app.',
      ] },
      { heading: 'Desktop app', paragraphs: [
        'The tavya app for Mac, Windows and Linux shows the same console as the website and handles the same data. In addition:',
      ], bullets: [
        'Sign-in: you sign in in your browser, which hands the app a single-use code through an address on your own computer that only the app listens on; the app never sees your password. It keeps an ordinary session, listed under Profile → Apps and tokens, and, where the computer has a keychain, a sign-in token encrypted by the computer’s keychain. Signing out deletes both.',
        'Notifications: only when you turn on “Push to this device”, the app registers a random name for the computer with your account. tavya sends its notifications over the app’s own connection to tavya while the app runs, through no other company, and your computer shows them.',
        'Dictation: the microphone is used only while you dictate, as described under Dictation.',
        'Keep on this device: files you keep, and a cache of files you open in Files, are stored in the app’s folder on the computer and deleted when you remove them, clear the cache or sign out; the cache gives way first when space is needed. Text you edit while offline is kept there too until it uploads; it stays after you sign out, never uploaded as anyone else, until you upload or discard it. tavya is not told which files you keep or have opened.',
        'tavya in Finder and File Explorer (Mac and Windows): only for a project you add there, the app shows its files in Finder or File Explorer. The folders and file names are listed on the computer, but a file’s contents are downloaded only when you or another app opens it, or when you choose to always keep it on the device; edits, new files, renames and deletes you make there are sent to tavya (deleted files go to the project’s Trash). Each project you add signs in with its own token that can open only that project’s files, kept in the computer’s keychain or Credential Manager; removing the project or signing out revokes it. The app keeps a record of that project’s files on the computer (names, folders and versions) to know what changed. Removing a project or signing out never deletes an edit that has not uploaded yet: it is moved to a folder on the computer, and the app says where.',
        'Updates and downloads: the app asks tavya for its newest version when it starts and every few hours, and tavya sends it on to GitHub, where the app’s files are published. GitHub therefore sees the computer’s IP address and which file it fetches; downloading the app from the website works the same way. A copy installed from the Microsoft Store is installed and updated by the Microsoft Store instead, under Microsoft’s terms.',
        'Route agents’ browsing through this computer: only while you turn it on (in the app, or by running tavya relay in the tavya command-line tool), your computer opens the web connections that agents’ browsers ask for, for your own tasks and for other people’s tasks you allow, so the sites they visit see your computer’s IP address. It reaches only the public internet, never your home network unless you name a device on it. Where a site uses HTTPS the connection stays encrypted between the agent’s browser and the site: tavya and your computer pass its bytes on without reading them. tavya keeps, for 30 days, which task reached which host name and how much data it carried, and shows you this on your profile; never the addresses of pages or what they contain. Turning it off, or quitting the app, stops it at once.',
        'Launch at login and the Ask shortcut are settings kept on the computer. The app contains no advertising, analytics or crash-reporting code.',
      ] },
      { heading: 'Browser extension', paragraphs: [
        'The tavya extension for Chrome, Edge and other Chromium browsers lets agents of your tasks work in your own browser, with the sign-ins you already have. It connects only to tavya, and only while you are signed in. In addition:',
      ], bullets: [
        'What it reads: only the tabs it opens for agents, in their own tab group, and the tabs those open. An agent reads such a page as text, a screenshot or its console when the task asks, and that goes to tavya and to the agent’s model like any page an agent reads in its own browser. The extension cannot read your other tabs, your history, bookmarks or saved passwords. Of a site’s cookies and stored data it learns only whether there are any, for a site an agent opens, and copies them only for one site’s sign-in at the moment you give it, both as below.',
        'Giving a sign-in: when you choose “Give this sign-in to an agent” on a site, your browser first asks you to let the extension read that one site; with that, it copies only that site’s cookies and the storage of the page you are on, and gives the permission back at once. For one task, the copy is encrypted in your browser to a key that only that task’s computer holds, so tavya stores and passes on only the encrypted copy and cannot read it; it is opened on the task’s computer when the task uses it, and deleted when the task ends. For all your tasks, it is kept like your other saved passwords, encrypted by tavya. Either way it is your own item: only your tasks use it, its contents are never shown to an agent, and you can take it back in the extension or in Profile → Browser & computer, which also signs the task’s browser out of that site. An agent using it acts on that site as you, and the task’s computer can read what its browser holds, as it can for any site it signs into. tavya keeps, without anyone’s name, how often a site turned such a sign-in away, to warn the next person.',
        'Typing a saved login: when an agent fills a login, one-time code or key from your tavya vault into a page in its tab, tavya sends that value to the extension, which types it only if the field’s own page is on that login’s site, keeps the field masked, and keeps nothing of it. Only logins you could see yourself are typed into your browser, since you could read them there. The value is not given to the agent’s model, and the log records only that a login was filled, and where.',
        'Using your sign-ins: before an agent opens a site in your browser, the extension checks whether your browser holds sign-in data for it (its cookies or stored data, through the debugger permission; their values never leave your browser). If it does, and you have not lent that site to agents, it asks you once (or your Authorizer, an agent you set up to decide for you); a yes lends that site to all your tasks until you revoke it in Profile → Agents or in the extension. Signing in to a site with another account (“Sign in with Google” and the like) asks once for that site too. Sites holding no sign-in data open without asking, and tavya itself is never open to agents. tavya keeps the sites you lent, with your account.',
        'What agents do there: once a site opens, agents act on it as you would, without asking first: sending, posting, deleting, uploading, downloading and changing settings. A card from tavya pays only through a payment you approve (a spend request); on a site you lent them, a card that site keeps for you can be used as you could use it. Uploads send a file from the task to the site; downloads go to the task.',
        'What tavya keeps of what agents did: a log of which task used which site and what it did there (for example, “clicked”), without the pages’ contents or what was typed; the newest 500 entries, shown in Profile → Browser & computer, and what agents did as you, in Profile → Agents. The extension keeps its own last 300 on your computer.',
        'Sign-in: you sign in through your browser’s own sign-in window; the extension keeps a sign-in token in its storage on your computer, listed under Profile → Apps and tokens. Signing out, or removing the browser in Profile → Browser & computer, deletes it.',
        'Stop: one click in the extension stops every agent in that browser at once; removing the browser in Profile → Browser & computer disconnects it. The extension contains no advertising, analytics or crash-reporting code.',
      ] },
      { heading: 'Dictation', paragraphs: [
        'On Android (in any browser and in the tavya app), and where neither the browser nor the app has a speech recognizer of its own (the tavya desktop app, Firefox), the microphone button records in your browser only while you dictate, cuts what you say into phrases at each pause, and sends each phrase to tavya. tavya passes it through OpenRouter to AssemblyAI (or to Mistral when AssemblyAI is unavailable), asking for providers that train on none of it (and, where the organization turned on Zero data retention, that keep none of it), and returns the words to the field, where you can edit them before sending. tavya does not store the audio: it is held in memory only while the phrase is transcribed. Its cost is charged to the organization’s compute credit. On Android, when tavya cannot transcribe (the organization is out of credit, or transcription is unavailable), the browser’s or phone’s own recognizer takes over for that dictation and says so. With a browser’s or phone’s own recognizer, the browser or phone vendor (Google in Chrome and on Android, Apple in Safari and on iOS) recognizes the speech instead, under its terms.',
      ] },
      { heading: 'Your rights and complaints', paragraphs: [
        'Contact the privacy address shown on this page to request access, correction, erasure, restriction or portability where applicable. You may object to processing based on legitimate interests. Where we rely on consent, you may withdraw it at any time without affecting the lawfulness of processing before withdrawal. We may need proportionate information to verify your identity and authority; some rights depend on the purpose and legal basis of processing.',
        'For personal data controlled by your organization, direct requests to that organization; we assist it under the applicable processing agreement. You can also contact us so we can identify the appropriate route.',
        'You may complain to the UK Information Commissioner’s Office at https://ico.org.uk/make-a-complaint/ or telephone 0303 123 1113. You do not have to complain to us first. You may also have the right to complain to the supervisory authority where you live or work.',
      ] },
    ],
  },
  billing: {
    slug: 'billing', title: 'Subscription, Refund & Cancellation Terms', summary: 'Price display, automatic renewal, refunds, downgrades, and online cancellation.',
    sections: [
      { heading: 'Before a charge', paragraphs: [
        'Organization settings show the central plan catalog, current active-user total, currency, monthly billing frequency, renewal rule, and cancellation path before checkout. The payment provider shows the final summary before charge. Where checkout is provided by Paddle, Paddle is the merchant of record and reseller for that purchase, handles applicable customer sales taxes, and issues payment receipts. Paddle buyer terms and privacy information are presented at checkout.',
        'A subscription renews automatically at the displayed interval until canceled. Any future price change must be disclosed before it applies as required by law.',
        'Every price tavya shows is before tax: the payment provider adds the tax due where the buyer is. Before an owner confirms a charge to a saved payment method, tavya shows its total with tax; a checkout shows it before payment. Payments are handled by Paddle, and bank statements and card confirmations may show “Paddle”.',
      ] },
      { heading: 'Cancellation and renewal', paragraphs: [
        'An organization owner can cancel online at any time from Organization settings → Plan & billing, without requiring email or a support call. The billing portal is also available online. Cancellation normally takes effect at the end of the current paid period and prevents the next renewal.',
        'Deleting an account does not silently replace subscription cancellation. The account-deletion flow directs customers to cancel first and support must resolve any active billing relationship as part of deletion.',
      ] },
      { heading: 'Packs and managed compute', paragraphs: [
        `A paid plan includes managed storage and, where tavya offers it, a monthly amount of managed compute: cloud computers tavya runs for tasks of an organization that has not connected its own provider account. ${gb(STORAGE_PACK.bytes)} packs (${gb(STORAGE_PACK.bytes)} more storage each) add to the storage, billed monthly with the subscription; they end with it.`,
        'Adding a seat or a storage pack, or changing the plan, is charged at once for the rest of the current period (prorated), and removing one is credited the same way; if that payment is declined, nothing changes. The next bill is then the subscription’s monthly price.',
        `${pack} packs add managed compute: ${packCredit} of managed compute for ${pack} plus any tax, bought once and charged at once, to the payment method saved for the organization’s subscription or, where it has none or the owner chooses, at a checkout, with its own receipt from the payment provider. Nothing is bought without an owner’s confirmation or auto top-up (below). Compute from packs is used after the month’s amount, packs bought earlier first, and lasts until used or ${COMPUTE_PACK.expiryMonths} months after its payment, whichever comes first: compute still in a pack ${COMPUTE_PACK.expiryMonths} months after its payment expires. Packs stay usable if the subscription ends. They are not money, and are not refunded or paid out except where the law requires.`,
        'Compute top-ups bought before 5 December 2026 last until used. Monthly compute packs sold before that date stay until the subscription’s next renewal after it; they are removed before that renewal without charge, are not renewed, and owners are told a few days before.',
        `A plan the operator gifts is free until the operator removes it. A gifted Team covers the seats gifted with it; its owner can buy more seats, and an owner of a gifted plan can buy storage packs, at the prices above, on a subscription of their own beside the gift, billed and canceled like a paid plan's. Removing the last seat or pack from that subscription ends it at the end of the period paid for. ${pack} packs need no subscription.`,
        `Where tavya offers it, a new organization gets a free trial of ${dollars(COMPUTE_TRIAL.creditMicros / 10_000)} of managed compute, usable for its first ${COMPUTE_TRIAL.days} days, once per person: only the first organization a person creates has one. The trial is used before any other compute, does not renew and expires unused at its end; it is not money and is not refunded or paid out.`,
        `Managed compute also pays for the AI models agents use through tavya — the included model, where tavya offers one (an AI model tavya runs through OpenRouter, so agents need no login or key of the organization’s own), and any other model on OpenRouter an organization chooses — and for the images, video, speech, dictation and paid app tools they buy through tavya. These are charged at what tavya pays for them: the provider’s charge as it reports it, plus the fees tavya pays to buy it (OpenRouter’s ${percent(PROVIDER_PURCHASE_FEE.openrouter!)}) and to take payment for credit (${percent(PAYMENT_FEE_SHARE)}): ${times(passThroughMultiplier('openrouter'))} what OpenRouter charged, ${times(passThroughMultiplier(''))} what other providers charged. tavya shows, before a task starts, about how many times the included model’s cost a task on a chosen model costs. An organization’s own logins and API keys are billed by their providers, not by tavya.`,
        'Managed computers are charged against the month’s amount at twice the provider’s list price for the computer’s size and running time (and, where the provider charges for it, its disk, including while the computer is paused), as shown in Organization settings. Unused compute of the month’s amount does not carry over to the next month and is not refunded. Computers on an organization’s own provider account are billed by that provider, not by tavya.',
        `Before work runs on a managed computer, tavya sets aside the cost of its next ${COMPUTE_TERMS.holdMinutes} minutes from the compute left, and renews that while the work runs. What is set aside is not a charge: once the provider reports the actual usage, only that is charged and the rest is released. Work starts only if at least ${COMPUTE_TERMS.minStartMinutes} minutes of its computer fit. When the compute left no longer covers the next minutes, the agent is told a few minutes ahead, its turn is stopped and its computer paused with its files kept, and the work waits until more compute is added or the next month begins; it then continues by itself. tavya does not charge for compute used beyond the amount.`,
        `Auto top-up is off unless an organization owner turns it on in Plan & billing; it needs an active paid subscription. While it is on and the organization’s work needs more compute than is left, tavya buys a ${pack} pack as above, charged at once to the payment method saved for the subscription. It buys as many as the work needs, but never more in a calendar month than the monthly limit the owner set (before tax). A pack does not change the subscription or its renewal price. If a payment is declined, auto top-up pauses for a day and the owners are told. An owner can turn it off or change the limit at any time, for later packs.`,
        `When an organization’s compute is used up and not topped up, its owners are told by email and in tavya. If it is still used up ${COMPUTE_TERMS.graceDays} days later — or sooner for very large disks, once their cost beyond the amount would reach ${dollars(COMPUTE_TERMS.overrunCapMicros / 10_000)} of compute, but never less than ${COMPUTE_TERMS.minGraceHours === 1 ? 'an hour' : `${COMPUTE_TERMS.minGraceHours} hours`} later — its paused managed computers are hibernated: each is saved and its machine and disk deleted. The files its repositories track and their uncommitted changes are kept in managed storage and restored when its task continues; files Git ignores (such as installed dependencies, build output and caches) and running processes are deleted and not restored. Owners are reminded a day before, when there is more than a day, and told when it is done.`,
      ] },
      { heading: 'Refunds and downgrades', paragraphs: [
        'Request refunds or report duplicate or erroneous charges through the configured billing contact or the payment provider. Paddle purchases are subject to Paddle’s buyer terms and refund decisions. Statutory consumer rights are not excluded. Approved Paddle refunds are processed through Paddle, not by a separate direct payment from tavya.',
        'Plan, seat and storage-pack changes take effect after confirmation by the payment provider, and are charged or credited at once, prorated; compute packs are charged when bought. A downgrade can reduce feature or usage limits when confirmed; cancellation at period end is a separate action.',
        'If a subscription payment fails, the owners are told by email and in tavya, with a link to pay. What the subscription pays for (its plan, seats and storage packs) continues for 7 days, then stops until it is paid; compute packs already bought are not affected.',
      ] },
    ],
  },
  subprocessors: {
    slug: 'subprocessors', title: 'Subprocessor List', summary: 'Providers that may handle account, billing, repository, or workspace data.',
    sections: [
      { heading: 'Core and conditional providers', paragraphs: ['The exact provider set depends on deployment and customer configuration. A provider receives only the categories needed for its role.'], bullets: [
        'Paddle — merchant-of-record checkout, customer sales taxes, receipts, subscriptions, refunds, and related billing identifiers when Paddle is selected. Paddle also acts as an independent controller for its own payment and legal obligations; it does not receive repository/workspace content for subscription billing.',
        'Stripe — legacy subscription billing where configured, and the separate agent-card integration when selected; receives the account and payment information required for those functions, not repository/workspace content for subscription billing.',
        'OpenAI and Anthropic — prompts, selected repository/workspace context, attachments, and outputs when their model or connected subscription is selected. BYOK uses the customer’s provider account; managed usage uses the operator’s account.',
        'OpenRouter — prompts, selected repository/workspace context, attachments, and outputs when the included model (tavya’s managed model) or a customer’s own OpenRouter key is selected; OpenRouter passes them to the provider of the model chosen. On tavya’s key (the included model, or another OpenRouter model run on an organization’s compute), only to providers that OpenRouter lists as not training on prompts. An organization that turns on Zero data retention (Settings → Agents) limits every OpenRouter request made for it, on tavya’s key or its own, to providers that OpenRouter lists as retaining no prompts or outputs, and Claude Code and Codex then do not run on its compute credit; models no such provider serves are then unavailable to it. Also the audio of dictated phrases on Android and where the browser or app has no speech recognizer of its own, passed to AssemblyAI (or Mistral when AssemblyAI is unavailable) under the same rules; tavya does not store it.',
        'E2B, Daytona, Fly.io, Hetzner Cloud, Amazon Web Services (AWS), Google Cloud or Agent37 — isolated compute (on Fly.io, Hetzner, AWS, Google Cloud and Agent37, a virtual machine and its disk volume in the region the organization or operator chose), repository checkout, workspace files, environment variables made available to the world, command traffic, and resulting artifacts when that cloud world provider is selected. An organization’s own provider account is used when it connects one; otherwise tasks run on the operator’s account (managed compute), where available.',
        'one.com — VPS hosting and server backups where used by the operator. This can include application databases and encrypted vault material, plus, until it is removed in November 2026, the copy of stored objects made before they moved to Cloudflare R2. A core-hosting location is not a location guarantee for model calls, sandboxes or integrations.',
        'Cloudflare (R2, Email Routing) — managed object storage in R2’s EU jurisdiction, which keeps stored objects in EU data centres: world checkpoints and project resource data (encrypted by tavya before upload), review attachments and conversation exports; and, in a separate bucket, encrypted backups of tavya’s databases (encrypted before upload; kept 31 days); and, for agent mailboxes, inbound email routing that delivers messages to tavya without storing them. Deleted objects are kept up to 30 days so backups stay restorable. Data an organization places in a storage bucket it connects itself goes to that bucket instead.',
        'Cloudflare (Workers) — carries resource saves and reads between task sandboxes and the organization’s storage (managed R2, or a bucket it connects), so they need not pass through tavya’s servers. The data is encrypted before it leaves the sandbox, passes through the Cloudflare location nearest the sandbox (which may be outside the EU), and is not stored there.',
        'Google (Firebase Cloud Messaging) — delivering notifications to the tavya phone apps a person turned push on for (on iPhone and iPad together with Apple’s Push Notification service): the device’s push token and each notification’s title, short status and the console page it opens. Notifications to a browser instead go through that browser vendor’s push service, encrypted so that the vendor cannot read them.',
        'GitHub — hosts the desktop app’s installers and updates (the releases of tavya’s public repository): a download from the website and every update check of the app are sent there, so GitHub sees the computer’s IP address and the file it fetches. Separately, a repository host a customer connects is listed below.',
        'Resend — transactional account, verification, security and support-notification email where configured; receives recipient addresses and message contents, not unrestricted repository access.',
        'Composio — managed connection brokerage where configured; may handle connection credentials and tool requests/results. A broker engaged by the operator is distinct from the customer-selected destination service.',
        'Configured database, object-storage, hosting, email, monitoring, and support providers — account records, service metadata, stored objects, transactional messages, diagnostics, or support content as needed for their function.',
        'Customer-selected repository hosts and integrations (for example GitHub) — data the customer directs tavya to read or write under the customer’s connection. These may be independent services as well as processors acting on the customer’s instructions.',
      ] },
      { heading: 'Roles, locations and changes', paragraphs: [
        'This list includes conditional providers and independent services, not a claim that every named company is a subprocessor for every customer. Providers engaged by the operator to process customer personal data are subject to the DPA; independently selected destinations and payment providers may have different roles. Neither BYOK nor customer selection alone determines the legal role.',
        'The operator must supply the current applicable subprocessor identities, functions and processing-country information before processing under the DPA. A provider offering a choice of regions does not establish which region is in use. Ask the DPA contact for the deployment-specific record; unknown locations must not be represented as verified.',
        'The operator will notify affected customers before adding or replacing a subprocessor and allow a reasonable opportunity to object on data-protection grounds before the change, as described in the DPA. Publishing an updated list alone does not replace a required notification.',
      ] },
    ],
  },
  security: {
    slug: 'security', title: 'Security & Contact', summary: 'Security posture, responsible disclosure, and incident contact.',
    sections: [
      { heading: 'Operational safeguards', paragraphs: [
        'tavya uses scoped authorization, isolated execution worlds, encrypted credential storage, reviewed change flows, audit events, and provider-specific access boundaries. Customers remain responsible for repository permissions, connected accounts, agent grants, budgets, and reviewing proposed changes.',
        'No SOC 2, ISO 27001, HIPAA, PCI, GDPR, or other certification or compliance status is claimed unless a separately signed document explicitly says so. The subscription payment provider handles payment-card entry; that fact alone is not a tavya certification.',
      ] },
      { heading: 'Responsible disclosure', paragraphs: ['Send suspected vulnerabilities to the configured security contact with reproduction details, impact, and a safe way to reply. Do not access other customers’ data, degrade service, or publicly disclose an unresolved issue. The operator will acknowledge and coordinate in good faith; this policy does not offer a bounty or guaranteed response time.'] },
      { heading: 'Incidents', paragraphs: ['Customers should use the configured incident contact for suspected account compromise or exposure. The operator will investigate, contain, preserve relevant evidence, and notify affected customers as required by contract and applicable law.'] },
    ],
  },
  data: {
    slug: 'data', title: 'Data Controls', summary: 'Retention, export, account deletion, and incident-response paths.',
    sections: [
      { heading: 'Retention', paragraphs: [
        'Active account, project, task, audit, workspace, and billing records are retained while needed to provide and secure the service. Execution worlds may be short-lived or hibernated by their provider; adopted project resources and repository history follow their configured storage and Git retention.',
        'Retention decisions depend on whether an account or project is active, whether records are needed to complete an authorized task or resolve a dispute, statutory accounting requirements, security investigations and legal holds. Information must not be retained merely because storage is available. The operator must document the applicable periods and review retained exceptions.',
        'Managed storage has a limit set by the organization’s plan and any storage packs. While an organization is over its limit, for example after a subscription ends or lapses, it can view, download and delete stored data but cannot add more; saving the work in progress of its tasks continues. Its owners are notified when it goes over and 30 and 7 days before deletion. If it is still over the limit 12 months after going over, stored data is deleted, finished tasks’ saved workspaces and older versions first, until it fits. Saved workspaces of done or cancelled tasks are deleted 30 days after the task ends; their committed work remains on their branches. Older versions of project data in managed storage are deleted 30 days after a newer version replaces them, unless a task still uses them; data in a storage bucket an organization connects itself keeps every version.',
        'Account deletion is an operator-reviewed process, not an automatic purge triggered by subscription cancellation. Backup copies and data held by connected services require separate handling. An offboarding response must identify retained categories, their reason and applicable period or expiry criteria rather than promise immediate deletion everywhere. Retention exceptions must be reviewed and ended when their purpose no longer applies.',
        'Provider backup retention and local application-backup retention are separate. Deleting active data does not instantly erase historical backups. Retained copies must be restricted from ordinary use, expire under the applicable backup cycle, and have completed deletion requests reapplied before restored data is returned to service. Backups do not preserve all external services or live sandbox state.',
      ] },
      { heading: 'Export', paragraphs: ['A signed-in user can download a personal JSON archive from Profile → Data & account. Organization administrators can export organization records from Settings. Repository data remains exportable through its repository host; adopted resources should be downloaded before deletion. Contact support for a business offboarding export if the online exports are insufficient.'] },
      { heading: 'Account deletion', paragraphs: [
        'Request deletion from Profile → Data & account, on the website or in the tavya apps (Delete account → Request deletion). The online request records the time and gives the configured privacy contact. Cancel an active subscription first. The operator must verify authority, address organizations or resources that need a new owner, and confirm the deletion scope before irreversible removal.',
        'Deletion removes or de-identifies the requesting account and customer-controlled data that no other customer must retain, subject to the limited retention reasons above. The response will identify anything that cannot yet be deleted and why.',
      ] },
      { heading: 'Security incidents and privacy requests', paragraphs: ['Use the configured incident address for urgent suspected compromise and the privacy address for data-subject requests. Do not place credentials, private keys, or unnecessary repository content in the initial message.'] },
    ],
  },
  dpa: {
    slug: 'dpa', title: 'Data Processing Addendum', summary: 'Processing terms for personal data the operator handles on a customer’s behalf.',
    sections: [
      { heading: 'Parties, scope and precedence', paragraphs: [
        'This Addendum is part of the Terms between the customer accepting them and the operator identified on this page. It applies whenever the operator processes personal data as the customer’s processor, or as its subprocessor where the customer acts for another controller. It is not limited to sensitive or regulated-sector data. Controller and processor have the meanings given by applicable data protection law.',
        'The customer determines the lawful purposes, has the necessary authority to give instructions and must provide required notices and a lawful basis for its processing. This Addendum does not cover the operator’s separate controller activities described in the Privacy Policy. For processing within scope it prevails over conflicting Terms, without limiting mandatory law or applicable transfer clauses.',
      ] },
      { heading: 'Processing description and instructions', paragraphs: [
        'The subject matter is customer-directed agent orchestration. Processing comprises receiving, storing, retrieving, transmitting, executing against, exporting and deleting task, repository, workspace and integration data to provide and support the service. It lasts for the service relationship and subsequent return/deletion handling, not an unlimited right to reuse customer data.',
        'Data subjects may include customer users, employees, contractors, customers, contacts and people mentioned in supplied content. Data may include names, contact details, account identifiers, communications, repository metadata, task content and other personal data the customer is authorized to supply. Customers must assess suitability before supplying special-category or similarly sensitive data; this service makes no regulated-sector certification promise.',
        'Instructions are documented through the agreement, customer settings, authorized tasks and written support requests, including instructions about destinations. The operator will process only on those instructions unless applicable law requires otherwise, in which case it will inform the customer before processing unless legally prohibited. It will promptly flag an instruction it considers contrary to applicable data protection law.',
      ] },
      { heading: 'Confidentiality and security', paragraphs: [
        'The operator will restrict access to authorized people who need it and are subject to appropriate confidentiality obligations. It will maintain technical and organizational measures appropriate to the processing risks, including access controls, protected credentials, separation of customer work, security logging and recovery procedures. The Security page describes the service safeguards without asserting certifications or a guaranteed recovery time.',
        'The operator will assess these measures and test recovery proportionately. The customer must configure its own accounts, agent permissions and credentials securely. Customer responsibilities do not remove the operator’s obligations for systems it controls.',
      ] },
      { heading: 'Subprocessors and customer-selected destinations', paragraphs: [
        'The customer gives general authorization for the operator to engage the applicable subprocessors disclosed for its deployment. Before adding or replacing one, the operator will notify affected customers of its identity, function and relevant locations and give a reasonable opportunity to object on data-protection grounds. The parties will seek a practical resolution; if none is possible, the customer may discontinue the affected processing before the change.',
        'The operator will impose equivalent applicable processing obligations by binding contract and remains responsible to the customer for its subprocessors’ performance. Customer-connected independent services are distinguished as described in the Privacy Policy; selecting a service or supplying an API key does not, by itself, determine the parties’ legal roles.',
      ] },
      { heading: 'International processing', paragraphs: [
        'Customer instructions may involve international processing. For restricted transfers for which the operator is responsible, it will establish a valid adequacy basis or appropriate safeguards required by applicable law before transferring, including the applicable UK or EU transfer instrument and assessment where needed. This Addendum is not itself an executed international-transfer instrument and does not waive those requirements.',
        'The operator will provide information about the applicable safeguards through the DPA contact. It will not represent an unverified region or an unsigned provider agreement as an established safeguard.',
      ] },
      { heading: 'Rights, incidents and assistance', paragraphs: [
        'Taking account of the nature of processing and information available, the operator will assist the customer with data-subject requests, security obligations, breach assessment and notifications, impact assessments and consultation with supervisory authorities. Requests received directly about customer-controlled data will be referred to the customer unless law requires another response.',
        'The operator will notify the customer without undue delay after becoming aware of a personal-data breach affecting data within this Addendum and supply available information, updates and reasonable cooperation for investigation and mitigation. The customer decides its own notifications where it is controller; no provision postpones either party’s statutory deadlines.',
      ] },
      { heading: 'Return, deletion and restricted backups', paragraphs: [
        'At the end of the relevant processing, the operator will, at the customer’s choice, return or delete the personal data and delete remaining copies unless applicable law requires retention. Data controls explains the authenticated request and export routes. The operator will confirm the scope and any justified retention, including the applicable backup expiry cycle, rather than treating subscription cancellation as an erasure request.',
        'Where immediate removal from a historical backup is not feasible, the retained data must be put beyond ordinary use and erased as soon as practicable under an appropriate expiry cycle. Any restoration must reapply completed deletion requests before returning affected data to use. Independent destination services and data another customer lawfully retains require separate handling.',
      ] },
      { heading: 'Evidence, audits and contact', paragraphs: [
        'The operator will make available information necessary to demonstrate compliance with these processing obligations and allow and contribute to audits and inspections by the customer or its appointed auditor. The parties will coordinate proportionate arrangements that protect other customers’ confidentiality and service security, without excluding mandatory audit rights.',
        'Use the DPA contact on this page for deployment details, processing instructions, objections and audit arrangements. A separately negotiated processing agreement may supplement or replace this Addendum when expressly agreed. Its publication does not claim that every operational prerequisite has been verified.',
      ] },
    ],
  },
};

const withSiteName = (text: string, siteName: string) => text.replace(/\btavya\b/g, siteName);
const namedPolicy = (document: Omit<PolicyDocument, 'version' | 'effectiveDate'>, siteName: string) => ({
  ...document,
  summary: withSiteName(document.summary, siteName),
  sections: document.sections.map((section) => ({
    ...section,
    paragraphs: section.paragraphs.map((paragraph) => withSiteName(paragraph, siteName)),
    ...(section.bullets ? { bullets: section.bullets.map((bullet) => withSiteName(bullet, siteName)) } : {}),
  })),
});

export const POLICY_SLUGS = Object.keys(docs) as PolicySlug[];
export const ACCEPTANCE_POLICIES: Record<AcceptanceContext, PolicySlug[]> = {
  signup: ['terms', 'acceptable-use', 'privacy'],
  checkout: ['terms', 'privacy', 'billing'],
};

/** Exact product disclosures shown before an organization checkout and frozen
 * beside the billing service's authoritative commercial snapshot afterward. */
export const CHECKOUT_DISCLOSURES = Object.freeze({
  autoRenews: true,
  renewalDisclosure: 'The subscription renews monthly until canceled.',
  cancellationDisclosure: 'Cancel online from Organization settings before renewal; cancellation normally takes effect at the end of the current paid period.',
  refundDisclosure: 'Refunds are subject to applicable law and the payment provider’s buyer terms. Request a refund through billing support or the payment provider.',
  /** Said at checkout, in every confirm and e-mail about a payment (DB-7). */
  processorDisclosure: 'Payments are handled by Paddle; your bank may show "Paddle".',
});

export function policyVersions(context: AcceptanceContext): Record<string, string> {
  return Object.fromEntries(ACCEPTANCE_POLICIES[context].map((slug) => [slug, POLICY_VERSION]));
}

export function assertPolicyAcceptance(context: AcceptanceContext, accepted: unknown, versions: unknown): Record<string, string> {
  if (accepted !== true) throw new Error('affirmative policy acceptance is required');
  const expected = policyVersions(context);
  if (!versions || typeof versions !== 'object' || Array.isArray(versions)) throw new Error('policy versions are required');
  for (const [slug, version] of Object.entries(expected)) {
    if ((versions as Record<string, unknown>)[slug] !== version) throw new Error(`current ${slug} policy version ${version} must be accepted`);
  }
  return expected;
}

export interface LaunchConfig {
  paidLaunch: boolean;
  operatorName?: string;
  operatorCountry?: string;
  governingLaw?: string;
  legalNoticeAddress?: string;
  contacts: { legal?: string; privacy?: string; security?: string; incident?: string; dpa?: string; billing?: string };
  missing: string[];
  ready: boolean;
}

export interface StoredLaunchConfig {
  paidLaunch?: boolean;
  operatorName?: string;
  operatorCountry?: string;
  governingLaw?: string;
  legalNoticeAddress?: string;
  contacts?: LaunchConfig['contacts'];
}

/** Resolve founder-entered installation settings before the legacy environment
 * bootstrap values. Environment variables remain an upgrade path, but the
 * normal hosted setup is persisted and editable in Installation settings. */
export function launchConfig(env: NodeJS.ProcessEnv = process.env, stored?: StoredLaunchConfig): LaunchConfig {
  const storedValues: Record<string, string | undefined> = {
    KARMAX_LEGAL_ENTITY_NAME: stored?.operatorName,
    KARMAX_LEGAL_ENTITY_COUNTRY: stored?.operatorCountry,
    KARMAX_GOVERNING_LAW: stored?.governingLaw,
    KARMAX_LEGAL_NOTICE_ADDRESS: stored?.legalNoticeAddress,
    KARMAX_LEGAL_EMAIL: stored?.contacts?.legal,
    KARMAX_PRIVACY_EMAIL: stored?.contacts?.privacy,
    KARMAX_SECURITY_EMAIL: stored?.contacts?.security,
    KARMAX_INCIDENT_EMAIL: stored?.contacts?.incident,
    KARMAX_DPA_EMAIL: stored?.contacts?.dpa,
    KARMAX_BILLING_EMAIL: stored?.contacts?.billing,
  };
  const value = (name: string) => storedValues[name]?.trim() || env[name]?.trim() || undefined;
  const email = (name: string) => {
    const candidate = value(name);
    return candidate && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(candidate) ? candidate : undefined;
  };
  const contacts = {
    legal: email('KARMAX_LEGAL_EMAIL'), privacy: email('KARMAX_PRIVACY_EMAIL'),
    security: email('KARMAX_SECURITY_EMAIL'), incident: email('KARMAX_INCIDENT_EMAIL'),
    dpa: email('KARMAX_DPA_EMAIL'), billing: email('KARMAX_BILLING_EMAIL'),
  };
  const required: Array<[string, unknown]> = [
    ['KARMAX_LEGAL_ENTITY_NAME', value('KARMAX_LEGAL_ENTITY_NAME')],
    ['KARMAX_LEGAL_ENTITY_COUNTRY', value('KARMAX_LEGAL_ENTITY_COUNTRY')],
    ['KARMAX_GOVERNING_LAW', value('KARMAX_GOVERNING_LAW')],
    ['KARMAX_LEGAL_NOTICE_ADDRESS', value('KARMAX_LEGAL_NOTICE_ADDRESS')],
    ['KARMAX_LEGAL_EMAIL', contacts.legal], ['KARMAX_PRIVACY_EMAIL', contacts.privacy],
    ['KARMAX_SECURITY_EMAIL', contacts.security], ['KARMAX_INCIDENT_EMAIL', contacts.incident],
    ['KARMAX_DPA_EMAIL', contacts.dpa], ['KARMAX_BILLING_EMAIL', contacts.billing],
  ];
  const missing = required.filter(([, configured]) => configured === undefined).map(([name]) => name);
  return {
    paidLaunch: stored?.paidLaunch ?? value('KARMAX_PAID_LAUNCH') === '1',
    operatorName: value('KARMAX_LEGAL_ENTITY_NAME'), operatorCountry: value('KARMAX_LEGAL_ENTITY_COUNTRY'),
    governingLaw: value('KARMAX_GOVERNING_LAW'), legalNoticeAddress: value('KARMAX_LEGAL_NOTICE_ADDRESS'), contacts,
    missing, ready: missing.length === 0,
  };
}

export function publicLaunchInfo(env: NodeJS.ProcessEnv = process.env, stored?: StoredLaunchConfig,
  siteName = DEFAULT_SITE_NAME) {
  const config = launchConfig(env, stored);
  return {
    policyVersion: POLICY_VERSION, effectiveDate: POLICY_EFFECTIVE_DATE,
    // Opening paid checkout is the operator adopting the policies, once: a new
    // version takes effect on its deploy, with no further approval.
    draftNotice: config.paidLaunch ? undefined : POLICY_DRAFT_NOTICE,
    policies: POLICY_SLUGS.map((slug) => ({ slug, title: docs[slug].title,
      summary: withSiteName(docs[slug].summary, siteName), version: POLICY_VERSION })),
    acceptance: { signup: policyVersions('signup'), checkout: policyVersions('checkout') },
    pricingCatalog: Object.values(HOSTED_PLANS).map((plan) => ({ ...plan, currency: 'usd' as const,
      billingInterval: 'month' as const })),
    packs: { storage: STORAGE_PACK, compute: COMPUTE_PACK, computePriceMultiplier: COMPUTE_PRICE_MULTIPLIER, computeTopUpCents: COMPUTE_PACK.priceCents,
      passThroughMultipliers: { openrouter: passThroughMultiplier('openrouter'), other: passThroughMultiplier('') } },
    trial: COMPUTE_TRIAL,
    checkoutDisclosures: CHECKOUT_DISCLOSURES,
    // These are deliberately public operator fields, not private KYC details.
    // Publishing them must not depend on opening checkout or approving drafts.
    operator: config.operatorName && config.operatorCountry && config.legalNoticeAddress ? { name: config.operatorName, country: config.operatorCountry, governingLaw: config.governingLaw,
      legalNoticeAddress: config.legalNoticeAddress } : null,
    contacts: config.contacts,
    paidLaunch: config.paidLaunch, ready: config.ready,
  };
}

export function assertPaidLaunchReady(env: NodeJS.ProcessEnv = process.env, stored?: StoredLaunchConfig): LaunchConfig {
  const config = launchConfig(env, stored);
  if (!config.paidLaunch) throw new Error('paid checkout is not enabled');
  if (!config.ready) throw new Error(`paid checkout is unavailable until the launch checklist is complete: ${config.missing.join(', ')}`);
  return config;
}

export function policyDocument(slug: string, env: NodeJS.ProcessEnv = process.env, stored?: StoredLaunchConfig,
  siteName = DEFAULT_SITE_NAME): (PolicyDocument & { draftNotice?: string; operator: ReturnType<typeof publicLaunchInfo>['operator']; contacts: LaunchConfig['contacts'] }) | undefined {
  if (!POLICY_SLUGS.includes(slug as PolicySlug)) return undefined;
  const info = publicLaunchInfo(env, stored, siteName);
  return { ...namedPolicy(docs[slug as PolicySlug], siteName), version: POLICY_VERSION, effectiveDate: POLICY_EFFECTIVE_DATE,
    draftNotice: info.draftNotice, operator: info.operator, contacts: info.contacts };
}
