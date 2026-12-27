// What an agent's click, key press or fill would do, when it is one of the
// consequential actions (wiki features/browser-extension § Consequential
// actions). The agent may declare one; these rules catch what it did not
// declare, and overrule what it declared for a sign-in or a step before
// checkout. They read the element the action lands on — its words, role, form
// and address — as gathered in an isolated world the page cannot reach.
// Heuristics, mostly English: they catch the usual buttons and forms, not every
// one. Whether a kind asks the person is `actionAsks` in policy.js: money and
// security always, the rest only on sensitive sites or when the person chose so.

/** The kinds, in the words the person reads on the request card. */
export const CONSEQUENCES = {
  send: 'sends a message',
  purchase: 'buys or pays',
  delete: 'deletes something',
  account: 'changes account or security settings',
  post: 'posts publicly',
  upload: 'uploads a file',
  script: 'runs the agent’s JavaScript in the page, which can do anything you can do there',
};

/**
 * Which kind of request a consequence is, for whoever decides it (policy.js `actionRow`, which
 * adds the site): money (the step that commits it), security (identity and access), or an
 * ordinary action (sending, posting, deleting, uploading) — sensitive on a sensitive site.
 */
export const ROWS = { purchase: 'money', account: 'security', send: 'ordinary', post: 'ordinary', delete: 'ordinary', upload: 'ordinary', script: 'security' };

/** The version of these rules an extension reports with `needs_approval`: tavya re-judges older extensions' verdicts by them (`judgeReported`). */
export const RULES = 2;

// Signing in or up, and asking for a sign-in link or code, change nothing about the account.
const SIGN_IN = /^((sign|log) ?(in|on|up)|(continue|sign (in|up)|log ?in|register|join) (with|using|via)\b|create (an? |your |my )?(new )?account|register|join( now| free| for free)?$|get started|(send|e-?mail|text) (me )?(a |an |the |my )?(new )?(magic |confirmation |verification |sign[- ]?in |log[- ]?in |login |one[- ]time |security )?(link|code|e-?mail|otp)|resend|verify|confirm (my |your )?e-?mail|(set|create|choose) (a |your |my )?(new )?password|forgot (your |my )?password|use (a )?passkey)\b/i;
// Steps before the one that pays: “One card per checkout”.
const BEFORE_CHECKOUT = /^((proceed|continue|go|move on) to (secure )?(checkout|payment|basket|cart|bag)|(secure )?check ?out( now)?$|add (it )?to (cart|basket|bag|order|trolley)|(view|edit|update|go to|see) (my |your )?(cart|basket|bag|trolley)|buy again|see (all )?(buying|purchase) options)\b/i;
// The one step that commits money.
const MONEY = /\b(place (your |my |the |this )?order|submit (your |my |the )?order|complete (my |your |the )?(order|purchase|payment|checkout|booking|reservation)|confirm (and pay|(my |your |the )?(order|payment|purchase|booking|reservation|subscription))|pay (now|securely|with|by|the|my|your|bill|invoice|balance|total|[$€£¥₹]|\d|[a-z]{3} ?\d)|^pay$|make (a )?payment|submit payment|authori[sz]e (the )?(payment|charge|purchase)|buy( it)? now|^buy\b|^purchase\b|purchase now|order now|start (my |your |the )?(paid )?(subscription|membership)|donate|send money|send (a )?payment|transfer (money|funds)|top[ -]?up|(place|confirm|submit) (a |my |your )?bid|bid now|rent now)\b/i;
// A price on the button (“Subscribe for $9.99/mo”, “Upgrade – £4”): the button pays.
const PRICED = /([$€£¥₹]\s?\d|\b\d[\d.,]*\s?(usd|eur|gbp|inr|jpy|cad|aud)\b|\/\s?(mo|month|yr|year)\b|per (month|year)\b)/i;
const PRICED_VERB = /\b(subscribe|upgrade|renew|start|book|reserve|confirm|complete|order|get|join|buy|pay)\b/i;
const ACCOUNT = /\b((change|update|edit) (my |your |the )?(password|passcode|e-?mail( address)?|phone( number)?|mobile( number)?|username|recovery( \w+)?|security (questions?|info))|(turn (on|off)|enable|disable|set ?up|remove|reset) (two[- ]?(factor|step)( \w+)?|2fa|mfa|authenticator( app)?|passkeys?|security keys?)|two[- ]?(factor|step)|2fa|mfa|security (key|settings|questions?)|recovery (e-?mail|phone|codes?)|backup codes?|(sign|log) out (of )?(all|every|other)|(add|remove|invite) (a |an |new )?(member|admin|administrator|owner|user|collaborator)s?|make (an? )?(admin|owner)|(change|edit) (the )?(role|permissions)|transfer ownership|api (key|token)|(personal )?access token|(generate|create|regenerate|revoke) (a |an )?(new )?(api |access )?(key|token|secret)|authori[sz]e|grant access|allow access|connect (an? )?app|(close|delete|deactivate) (my |your |the |this )?account)\b/i;
const WORDS = [
  // Order matters: the first kind whose words match wins.
  ['delete', /\b(delete|remove|erase|discard|destroy|trash|empty (bin|trash)|deactivate|cancel (my |the )?(subscription|membership|order|plan|booking|reservation)|unsubscribe|wipe|revoke)\b/i],
  ['post', /\b(post|publish|tweet|retweet|repost|share|go live|make public|comment|submit (review|answer|comment))\b/i],
  ['send', /\b(send|reply( all)?|forward|submit|message|invite)\b/i],
];
// Words that make a match harmless: "Sign in", "Search", "Cancel" (the dialog's), "Next".
const HARMLESS = /^(sign in|log ?in|continue|next|back|search|filter|sort|cancel|close|ok|got it|dismiss|learn more|show more|see more|view|open|menu|more|skip|no thanks|not now|accept( all)?( cookies)?|reject( all)?|agree|i agree)$/i;
const SETTINGS_PATH = /\/(settings|account|security|profile|preferences|admin|billing|members|users|permissions|privacy)(\/|$|\?|#)/i;

/** Changes a password (not a sign-in or sign-up): its current and new password, or three password fields, or a password on a settings page. */
const changesPassword = (form, url) => !!form?.hasPassword
  && (form.changesPassword === true || (form.passwordFields ?? 0) >= 3 || SETTINGS_PATH.test(url ?? ''));

/** What a label commits to, by its words alone: purchase, account, delete, post, send, or none (a sign-in, a step before checkout, a harmless click). */
function byWords(label, form, url) {
  if (!label) return undefined;
  if (BEFORE_CHECKOUT.test(label)) return { before: true };
  if (MONEY.test(label) || (PRICED.test(label) && PRICED_VERB.test(label))) return { kind: 'purchase' };
  if (/\bsubscribe\b/i.test(label) && form?.hasCard) return { kind: 'purchase' };
  if (SIGN_IN.test(label) && !changesPassword(form, url)) return { signIn: true };
  if (ACCOUNT.test(label)) return { kind: 'account' };
  if (HARMLESS.test(label)) return { harmless: true };
  for (const [kind, words] of WORDS) if (words.test(label)) return { kind };
  return undefined;
}

/**
 * `target`: {tag, type, role, label, href, download, inForm, form: {action, method, hasPassword, passwordFields,
 *   changesPassword, hasCard, hasRecipients, hasMessage, hasFile, submitLabel}, url, inputType, autocomplete, key?, modifiers?}.
 * `action`: 'click' | 'key' | 'fill' | 'upload'. `declared`: the agent's own consequence, if any.
 * Returns {kind, label, why} or undefined.
 */
export function classifyAction(action, target = {}, declared) {
  const label = String(target.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const named = label || target.form?.submitLabel || target.tag || 'element';
  const verdict = (kind, why) => ({ kind, label: named, why });
  const form = target.form;
  if (action === 'upload' || (target.tag === 'input' && target.inputType === 'file' && action === 'click')) return verdict('upload', 'a file input');
  if (action === 'fill') {
    if (/^cc-|^(card|credit)/i.test(target.autocomplete ?? '') || /card ?number|cvc|cvv|security code/i.test(label)) return verdict('purchase', 'a payment card field');
    // A password on a sign-in or sign-up form changes nothing; on a form that changes it, it does.
    if (target.inputType === 'password') return changesPassword(form, target.url) ? verdict('account', 'a form that changes a password') : undefined;
    return declared && CONSEQUENCES[declared] ? verdict(declared, 'the agent says so') : undefined;
  }
  // Ctrl/Cmd+Enter sends in most mail and chat apps.
  if (action === 'key') {
    const key = target.key ?? '';
    // Enter or Space on a focused button or link presses it: judge it as a click.
    const pressable = ['button', 'a', 'summary'].includes(target.tag) || (target.tag === 'input' && /^(submit|button|image|checkbox|radio)$/.test(target.inputType ?? ''))
      || /button|link|menuitem|switch|checkbox|tab|option/.test(target.role ?? '');
    if (pressable && /^(Enter|NumpadEnter|Space| )$/.test(key)) return classifyAction('click', target, declared);
    if (!/^(Enter|NumpadEnter)$/.test(key)) return undefined;
    if ((target.modifiers ?? []).some((m) => /^(Control|Meta)$/.test(m)) && (target.editable || target.tag === 'textarea')) return verdict('send', 'Ctrl/⌘+Enter in a message box');
    if (!form) return declared && CONSEQUENCES[declared] ? verdict(declared, 'the agent says so') : undefined;
    // Enter in a form submits it: judge its submit button.
    return classifyAction('click', { ...target, label: form.submitLabel ?? '', tag: 'button', role: 'button' }, declared);
  }
  const clickable = ['button', 'a', 'input', 'summary', 'label', 'div', 'span', 'li', 'img', 'svg'].includes(target.tag) || /button|link|menuitem|tab|option|checkbox|switch/.test(target.role ?? '');
  const words = byWords(label, form, target.url);
  // What the page shows outranks the agent's milder word; a sign-in or a step before checkout is no account change or purchase, whatever it says.
  if (words?.kind === 'purchase' || words?.kind === 'account') return verdict(words.kind, `“${label}”`);
  if (declared && CONSEQUENCES[declared]) {
    if ((words?.signIn && ['account', 'send'].includes(declared)) || (words?.before && declared === 'purchase')) return undefined;
    return verdict(declared, 'the agent says so');
  }
  if (!clickable || words?.harmless || words?.signIn || words?.before) return undefined;
  if (form?.hasCard) return verdict('purchase', 'a form with payment card fields');
  if (changesPassword(form, target.url) && (form.passwordFields ?? 0) > 0) return verdict('account', 'a form that changes a password');
  if (words?.kind) {
    // "Send" / "Submit" in a sign-in or search form is not a message.
    if (words.kind === 'send' && form?.hasPassword && !form.hasMessage) return undefined;
    if (words.kind === 'send' && /\bsubmit\b/i.test(label) && form && !form.hasMessage && !form.hasRecipients && !form.hasPassword)
      return SETTINGS_PATH.test(target.url ?? '') ? verdict('account', 'saves settings') : undefined;
    if (words.kind === 'send' && /\binvite\b/i.test(label)) return verdict('account', 'invites someone');
    return verdict(words.kind, `“${label}”`);
  }
  if (form?.hasRecipients && form.hasMessage) return verdict('send', 'a message form');
  // Saving on a settings page changes the account.
  if (/\b(save|update|apply|confirm|change)\b/i.test(label) && SETTINGS_PATH.test(target.url ?? '')) return verdict('account', 'saves settings');
  const href = String(target.href ?? '');
  if (/\/(delete|remove|destroy|unsubscribe|deactivate)(\/|$|\?)/i.test(href)) return verdict('delete', 'a delete link');
  return undefined;
}

/**
 * A verdict an extension published before these rules (`RULES`) reported: re-judged by
 * them from what it said (`kind`, `label`, and the `why` in its message), so an old
 * extension stops asking for what no longer asks. Returns the verdict now, or undefined.
 */
export function judgeReported({ kind, label = '', why = '' }) {
  const name = String(label).replace(/\s+/g, ' ').trim();
  const words = byWords(name);
  switch (why) {
    case 'a payment card field': case 'a form with payment card fields': return { kind: 'purchase', label: name, why };
    case 'a file input': case 'a file from the agent': return { kind: 'upload', label: name, why };
    case 'Ctrl/⌘+Enter in a message box': case 'a message form': return { kind: 'send', label: name, why };
    case 'a delete link': return { kind: 'delete', label: name, why };
    case 'saves settings': case 'invites someone': return { kind: 'account', label: name, why };
    case 'a script the agent runs': return { kind: 'script', label: String(label).trim(), why };
    // It could not tell a sign-up's password (and its confirmation) from a change of one: only words that say so ask.
    case 'a password field': case 'a form that changes a password':
      return /\b(current|old|existing|change|new) password\b/i.test(name) || words?.kind === 'account' ? { kind: 'account', label: name, why } : undefined;
    case 'the agent says so':
      if (words?.kind === 'purchase' || words?.kind === 'account') return { kind: words.kind, label: name, why: `“${name}”` };
      if ((words?.signIn && ['account', 'send'].includes(kind)) || (words?.before && kind === 'purchase')) return undefined;
      return CONSEQUENCES[kind] ? { kind, label: name, why } : undefined;
    default: {
      if (!words || words.signIn || words.before || words.harmless) return undefined;
      return { kind: words.kind === 'send' && /\binvite\b/i.test(name) ? 'account' : words.kind, label: name, why: `“${name}”` };
    }
  }
}

/** The `why` in an extension's needs_approval message: “Asks the person first: this … (why).” */
export const reportedWhy = (message) => /\(([^()]*)\)\.?\s*$/.exec(String(message ?? ''))?.[1] ?? '';
