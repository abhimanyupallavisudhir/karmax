import type { InboxItem } from './types.js';

/**
 * What a notification says (wiki features/push-and-voice § What it says; task
 * #1546): its title is what the person is asked to do, its body the task it is
 * about. Never the agent's own words: Chrome on Android reads each
 * notification's title and body with an on-device spam model, and an agent's
 * first line ("<site> has just texted a 6-digit code to <phone>…", "Approve
 * $<amount> at <site>") is exactly what a scam says. The words come from
 * fixed templates; the only free text is a question's optional headline, which
 * is scrubbed of anything a scam would carry (digits, amounts, links, emails).
 *
 * Pure: the push adapter, the Inbox API (the console's own popup) and the
 * replay script all use it.
 */
export interface AlertText {
  /** What to do: "Connect Gmail for #2", "Reply to #1531". */
  title: string;
  /** What about: the task's title (with its number when the title has none). */
  body: string;
  /** The request it asks to decide (its id), so a tap opens that item of the task's Status card. */
  item?: string;
}

/** One notification per task (or per notice): a new ask on it replaces the last. */
export const pushTag = (taskId: string): string => `tavya:${taskId}`;
/** The task (or notice) a tag stands for. */
export const tagTaskId = (tag: string): string | undefined => tag.startsWith('tavya:') ? tag.slice('tavya:'.length) : undefined;

/** How long an agent's headline may be. */
export const ALERT_HEADLINE_MAX = 60;

/** An agent's headline as stored on its ask's event: trimmed, at most 120
 * characters (scrubbed and clipped to ALERT_HEADLINE_MAX only when shown). */
export function headlineOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? [...text].slice(0, 120).join('') : undefined;
}
const TITLE_MAX = 80;
const BODY_MAX = 100;

/** A site request's origin, after its site (wiki features/simple-permissions § Where it came from): " (wikipedia.org’s sign-in)",
 * " (from wikipedia.org)". Only a bare site is named (the request stores one; anything else is left out). */
function cameText(payload: Record<string, unknown>): string {
  const from = typeof payload.from === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/.test(payload.from) ? payload.from : undefined;
  return from ? payload.signIn === true ? ` (${from}’s sign-in)` : ` (from ${from})` : '';
}

const clip = (text: string, max: number): string => {
  const chars = [...text];
  if (chars.length <= max) return text;
  // At a word boundary when there is one in the last third.
  const cut = chars.slice(0, max - 1).join('');
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.66 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
};

/** Markdown and layout away: one plain line. */
function plainLine(text: unknown): string {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/```[\s\S]*?(?:```|$)/g, '\n').split('\n')
    .map((part) => part.replace(/^[#>*\-\s]+/, '').replace(/\*\*|__|[`*_~]/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim())
    .find(Boolean) ?? '';
}

const URL_RE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi;
const EMAIL_RE = /[^\s@<>()]+@[^\s@<>()]+/g;
const AMOUNT_RE = /(?:[$€£¥₹]|\b(?:USD|EUR|GBP|INR)\s?)\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:USD|EUR|GBP|INR|dollars?|euros?|pounds?|rupees?)\b/gi;
const PHONE_RE = /\+?\d[\d\s().-]{5,}\d/g;

/**
 * An agent's headline as a notification may show it: one plain line without
 * links, email addresses, amounts, phone numbers or any word holding a digit
 * (codes, numbers, task references), at most {@link ALERT_HEADLINE_MAX}
 * characters. Empty when little is left: the caller falls back to its template.
 */
export function scrubHeadline(text: unknown, max = ALERT_HEADLINE_MAX): string {
  const line = cleanWords(plainLine(text));
  if ((line.match(/\p{L}/gu) ?? []).length < 3) return '';
  return clip(line, max);
}

/** One line of words without links, email addresses, amounts, phone numbers or any word holding a digit
 *  (a quick question's option is shown on a notification only when this leaves it unchanged: ask-answers.ts). */
export function cleanWords(line: string): string {
  const words = line.replace(URL_RE, ' ').replace(EMAIL_RE, ' ').replace(AMOUNT_RE, ' ').replace(PHONE_RE, ' ')
    .split(/\s+/)
    // A word with a digit is a code, a number or a reference; one with a dot between letters a domain or a file.
    .filter((word) => word && !/\d/.test(word) && !/[a-z]\.[a-z]/i.test(word) && !/^[$€£¥₹#@]+$/.test(word));
  return words.join(' ').replace(/\s+([,.;:!?])/g, '$1').replace(/^[\s,.;:!?–—-]+|[\s,;:–—-]+$/g, '').trim();
}

/**
 * A request's title as a notification may show it, only as it stands: the line when clean (cleanWords would leave it
 * unchanged), at least three letters, at most `max` characters, else ''. Nothing is scrubbed or clipped away, since
 * the title is what says what its answer grants. A task's number (#1731, #1731's) and a site's bare name (hallandco.com, no
 * digits) may stand in it: tavya's own templates show both ("Lend hallandco.com to #1731").
 */
export function verbatimLine(text: unknown, max: number): string {
  const line = plainLine(text).replace(/\s+/g, ' ').trim();
  if (!line || [...line].length > max || (line.match(/\p{L}/gu) ?? []).length < 3) return '';
  const masked = line.split(' ').map((word) => {
    // A word's quotes and brackets around it (“wise.com”, (github.com)) are not part of it.
    const [, head = '', core = word, tail = ''] = /^([“‘"(]*)(.*?)([?!.,;:)”’"]*)$/.exec(word) ?? [];
    return /^#\d+(?:['’]s)?$/.test(core) || /^(?:[a-z-]+\.)+[a-z]{2,}(?:['’]s)?$/i.test(core) ? `${head}Allowedword${tail}` : word;
  }).join(' ');
  return cleanWords(masked) === masked ? line : '';
}

/** A task's own title, as a notification's body: links, email addresses and phone numbers out. */
export function scrubTaskTitle(text: unknown): string {
  return plainLine(text).replace(URL_RE, '').replace(EMAIL_RE, '').replace(PHONE_RE, '')
    .replace(/\s+/g, ' ').replace(/^[\s,.;:–—-]+|[\s,;:–—-]+$/g, '').trim();
}

/** Known apps by their connection's toolkit; others are named from their slug. */
const APP_NAMES: Record<string, string> = {
  gmail: 'Gmail', gmailmcp: 'Gmail', googlecalendar: 'Google Calendar', calendarmcp: 'Google Calendar',
  googledrive: 'Google Drive', drivemcp: 'Google Drive', googledocs: 'Google Docs', googlesheets: 'Google Sheets',
  github: 'GitHub', gitlab: 'GitLab', slack: 'Slack', notion: 'Notion', linear: 'Linear', jira: 'Jira',
  twitter: 'X', x: 'X', reddit: 'Reddit', linkedin: 'LinkedIn', discord: 'Discord', blogger: 'Blogger',
  youtube: 'YouTube', dropbox: 'Dropbox', figma: 'Figma', stripe: 'Stripe', cloudflare: 'Cloudflare',
};

/** "mcp:gmailmcp.googleapis.com" → Gmail, "googlecalendar" → Google Calendar, "blogger" → Blogger. */
export function appDisplayName(toolkit: unknown): string | undefined {
  let slug = String(toolkit ?? '').trim().toLowerCase();
  if (!slug) return undefined;
  if (slug.startsWith('mcp:')) slug = slug.slice(4).replace(/^https?:\/\//, '').split(/[./]/)[0] ?? '';
  if (APP_NAMES[slug]) return APP_NAMES[slug];
  const base = slug.replace(/mcp$/, '').replace(/[^a-z]+/g, ' ').trim();
  if (base.length < 2) return undefined;
  return base.split(' ').map((word) => word[0]!.toUpperCase() + word.slice(1)).join(' ');
}

const PROVIDERS: Record<string, string> = { claude: 'Claude', codex: 'Codex', openai: 'OpenAI', opencode: 'OpenCode',
  gemini: 'Gemini', copilot: 'Copilot', kimi: 'Kimi', antigravity: 'Antigravity', grok: 'Grok' };

/** The vault item kinds a credential request names, as a person says them. */
function secretWord(type: unknown): string {
  const kind = String(type ?? '').toLowerCase();
  if (kind.includes('ssh')) return 'SSH key';
  if (kind.includes('card')) return 'card';
  if (kind.includes('login') || kind.includes('password')) return 'sign-in';
  if (kind.includes('key') || kind.includes('token')) return 'API key';
  return 'secret';
}

export interface AlertTextInput {
  kind: InboxItem['kind'];
  subject?: Record<string, unknown> | undefined;
  task?: { num?: number; title?: string; status?: string };
  /** The event the inbox row points at (its eventSeq): what was asked. */
  event?: { type: string; payload?: Record<string, unknown> };
  /** A credential request's vault item type (ssh-key, api-key, login, card…). */
  credentialType?: string;
  organizationName?: string;
  siteName?: string;
}

/** What a notification about this inbox row says (see the module comment). */
export function alertText(input: AlertTextInput): AlertText {
  const { kind, subject, task, event } = input;
  const site = input.siteName || 'tavya';
  const notice = subject && typeof subject.kind === 'string' ? noticeText(subject, input.organizationName || site) : undefined;
  if (notice) return { title: clip(notice.title, TITLE_MAX), body: clip(notice.body, BODY_MAX) };
  const ref = task?.num != null ? `#${task.num}` : 'a task';
  const taskTitle = scrubTaskTitle(task?.title) || site;
  const body = (withNumber: boolean) => clip(withNumber && task?.num != null ? `#${task.num} · ${taskTitle}` : taskTitle, BODY_MAX);
  const payload = (event?.payload ?? {}) as Record<string, unknown>;
  const headline = scrubHeadline(payload.headline);
  if (headline && (kind === 'escalated' || kind === 'mentioned')) return { title: headline, body: body(true) };
  const action = actionFor(kind, event, payload, input.credentialType, task);
  const item = (kind === 'approval-requested' || kind === 'needs-you') && typeof payload.requestId === 'string' && payload.requestId ? payload.requestId : undefined;
  return { title: clip(action.replace('{ref}', ref), TITLE_MAX), body: body(false), ...(item ? { item } : {}) };
}

function actionFor(kind: InboxItem['kind'], event: AlertTextInput['event'], payload: Record<string, unknown>,
  credentialType: string | undefined, task: AlertTextInput['task']): string {
  const type = event?.type ?? '';
  switch (kind) {
    case 'approval-requested':
      // A site of the person's own Chrome, or an app account: lending an identity (wiki features/simple-permissions).
      if (type === 'credential.approval-requested' && typeof payload.site === 'string')
        return payload.site === '*' ? 'Lend your browser to {ref}' : `Lend ${payload.site.replace(/^app:/, '')} to {ref}${cameText(payload)}`;
      // A site to add to a saved login (wiki features/login-sites § Adding a site).
      if (type === 'credential.approval-requested' && payload.kind === 'site') return 'Approve a new site for a login of {ref}';
      if (type === 'credential.approval-requested')
        return payload.mode === 'reveal' ? 'Approve showing a secret to {ref}' : `Approve ${secretWord(credentialType ?? payload.itemType)} use for {ref}`;
      if (type === 'connection.requested') return `Connect ${appDisplayName(payload.toolkit) ?? 'an app'} for {ref}`;
      if (type === 'relay.approval-requested') return 'Approve browsing for {ref}';
      // A payment its agent reported failed asks whether the card was charged, not for an approval.
      if (type.startsWith('spend.')) return payload.fillReport ? 'Was a payment for {ref} charged?'
        // A card too low (wiki features/payments § A card's limit too low): what to do, not an approval.
        : payload.funding === 'limit' ? 'Raise a card’s limit for {ref}' : payload.funding ? 'Add funds for a payment of {ref}' : 'Approve a payment for {ref}';
      if (type === 'permission.approval-requested') return 'Approve a permission for {ref}';
      if (type === 'authorization.approval-requested') return 'Approve access for {ref}';
      if (type === 'repository-access.approval-requested') return 'Approve repository access for {ref}';
      if (type === 'environment.approval-requested') return 'Approve an environment change for {ref}';
      if (type === 'mcp.elicitation-requested') {
        const via = String(payload.connectionId ?? '');
        if (via.startsWith('browser-signin:')) return 'Sign a model login back in for {ref}';
        return 'Answer an app for {ref}';
      }
      return 'Approve a request for {ref}';
    // A step only the person can take: turning on their computer's browsing relay (pramana#292).
    case 'needs-you': return 'Turn on browsing for {ref}';
    case 'escalated':
      if (type === 'view.updated' && payload.waitingFor === 'account') return 'Sign in a model account for {ref}';
      if (type === 'view.updated' && payload.waitingFor !== 'human' && ['failed', 'blocked'].includes(String(payload.status ?? '')))
        return '{ref} stopped: check it';
      if (type === 'view.updated' && payload.stage === 'escalated' && payload.waitingFor !== 'human') return '{ref} needs your help';
      return 'Reply to {ref}';
    case 'mentioned': return 'New message on {ref}';
    case 'review-requested': return 'Review {ref}';
    case 'assigned': return 'Pick up {ref}';
    case 'update': {
      const status = String(task?.status ?? payload.status ?? '');
      return status === 'failed' ? '{ref} failed' : status === 'cancelled' ? '{ref} was cancelled' : '{ref} is done';
    }
  }
  return 'Open {ref}';
}

/** The notices that are about no task: sign-ins, storage, credits, billing, service limits. */
function noticeText(subject: Record<string, unknown>, organization: string): AlertText | undefined {
  switch (subject.kind) {
    case 'credential': {
      const provider = PROVIDERS[String(subject.provider ?? '').toLowerCase()] ?? (appDisplayName(subject.provider) || 'model');
      const account = scrubTaskTitle(subject.account);
      // A login its provider refused (#1803): renew its plan when that is the fix, else sign in again.
      if (subject.reason === 'refused') return { title: subject.link ? `Renew the ${provider} plan` : `${provider} refused a login`,
        body: account ? `${account} · ${organization}` : organization };
      return { title: subject.reason === 'signed-out' ? `Sign in to ${provider} again` : `Renew the ${provider} sign-in`,
        body: account ? `${account} · ${organization}` : organization };
    }
    case 'storage': return { title: subject.stage === 'deleted' ? 'Stored data was removed' : 'Free up storage', body: organization };
    case 'compute': return { title: subject.trial ? 'Choose a plan' : 'Add credits', body: organization };
    case 'billing': return { title: 'Update the payment method', body: organization };
    // A person's one step for their browser or computer (wiki features/person-devices § The ask): one ring however many tasks wait.
    case 'device': {
      const n = Array.isArray(subject.tasks) ? subject.tasks.length : 1;
      return { title: scrubTaskTitle(subject.title) || 'Turn on your device', body: `${n} task${n === 1 ? '' : 's'} waiting · ${organization}` };
    }
    // Profile → Notifications → Test (#1596): a real ask of the person to themself, through the real path.
    case 'test': {
      const level = ['low', 'normal', 'high', 'critical'].includes(String(subject.urgency)) ? String(subject.urgency) : 'critical';
      return { title: `Test ${level} notification`, body: 'Alerts reach this device' };
    }
    case 'service-limit': {
      const service = scrubTaskTitle(subject.serviceName) || 'A service';
      const over = Number(subject.used) >= Number(subject.limit) && Number(subject.limit) > 0;
      return { title: subject.level === 'failed' ? `Check ${service} usage` : `${service} is ${over ? 'over' : 'near'} its limit`,
        body: 'Installation limits' };
    }
  }
  return undefined;
}
