// What an agent's click, key press or fill would do, when it is one of the
// actions that ask the person first (wiki features/browser-extension §
// Consequential actions). The agent may declare one; these rules catch what it
// did not declare. They read the element the action lands on — its words,
// role, form and address — as gathered in an isolated world the page cannot
// reach. Heuristics, mostly English: they catch the usual buttons and forms,
// not every one.

/** The kinds, in the words the person reads on the request card. */
export const CONSEQUENCES = {
  send: 'sends a message',
  purchase: 'buys or pays',
  delete: 'deletes something',
  account: 'changes account or security settings',
  post: 'posts publicly',
  upload: 'uploads a file',
};

const WORDS = [
  // Order matters: the first kind whose words match wins.
  ['purchase', /\b(buy|purchase|pay|checkout|check out|place (your |my )?order|order now|complete (order|purchase)|confirm (order|payment|purchase|booking)|book now|reserve now|subscribe|start (free )?trial|upgrade|donate|send money|transfer( money| funds)?|add (a )?(card|payment)|top up|bid)\b/i],
  ['delete', /\b(delete|remove|erase|discard|destroy|trash|empty (bin|trash)|deactivate|close (my |the )?account|cancel (my |the )?(subscription|membership|order|plan|account|booking|reservation)|unsubscribe|wipe|revoke)\b/i],
  ['account', /\b((change|reset|update|set) (my |your )?(password|e-?mail|phone( number)?|username|recovery)|two[- ]?(factor|step)|2fa|mfa|security (key|settings|questions?)|sign out (of )?(all|every)|log out (of )?(all|every)|(add|remove|invite) (a )?(member|admin|owner)|make (an )?admin|transfer ownership|api (key|token)|generate (a )?(new )?(key|token)|authori[sz]e|grant access|connect (an? )?app)\b/i],
  ['post', /\b(post|publish|tweet|retweet|repost|share|go live|make public|comment|submit (review|answer|comment))\b/i],
  ['send', /\b(send|reply( all)?|forward|submit|message|invite)\b/i],
];
// Words that make a match harmless: "Sign in", "Search", "Cancel" (the dialog's), "Next".
const HARMLESS = /^(sign in|log ?in|continue|next|back|search|filter|sort|cancel|close|ok|got it|dismiss|learn more|show more|see more|view|open|menu|more|skip|no thanks|not now|accept( all)?( cookies)?|reject( all)?|agree|i agree)$/i;
const SETTINGS_PATH = /\/(settings|account|security|profile|preferences|admin|billing|members|users|permissions|privacy)(\/|$|\?|#)/i;

/**
 * `target`: {tag, type, role, label, href, download, inForm, form: {action, method, hasPassword, hasCard,
 *   hasRecipients, hasMessage, hasFile, submitLabel}, url, inputType, autocomplete, key?, modifiers?}.
 * `action`: 'click' | 'key' | 'fill' | 'upload'. `declared`: the agent's own consequence, if any.
 * Returns {kind, label, why} or undefined.
 */
export function classifyAction(action, target = {}, declared) {
  const label = String(target.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const named = label || target.form?.submitLabel || target.tag || 'element';
  const verdict = (kind, why) => ({ kind, label: named, why });
  if (declared && CONSEQUENCES[declared]) return verdict(declared, 'the agent says so');
  if (action === 'upload' || (target.tag === 'input' && target.inputType === 'file' && action === 'click')) return verdict('upload', 'a file input');
  const form = target.form;
  if (action === 'fill') {
    if (target.inputType === 'password') return verdict('account', 'a password field');
    if (/^cc-|^(card|credit)/i.test(target.autocomplete ?? '') || /card ?number|cvc|cvv|security code/i.test(label)) return verdict('purchase', 'a payment card field');
    return undefined;
  }
  // Ctrl/Cmd+Enter sends in most mail and chat apps.
  if (action === 'key') {
    const key = target.key ?? '';
    // Enter or Space on a focused button or link presses it: judge it as a click.
    const pressable = ['button', 'a', 'summary'].includes(target.tag) || (target.tag === 'input' && /^(submit|button|image|checkbox|radio)$/.test(target.inputType ?? ''))
      || /button|link|menuitem|switch|checkbox|tab|option/.test(target.role ?? '');
    if (pressable && /^(Enter|NumpadEnter|Space| )$/.test(key)) return classifyAction('click', target, undefined);
    if (!/^(Enter|NumpadEnter)$/.test(key)) return undefined;
    if ((target.modifiers ?? []).some((m) => /^(Control|Meta)$/.test(m)) && (target.editable || target.tag === 'textarea')) return verdict('send', 'Ctrl/⌘+Enter in a message box');
    if (!form) return undefined;
    // Enter in a form submits it: judge its submit button.
    return classifyAction('click', { ...target, label: form.submitLabel ?? '', tag: 'button', role: 'button' }, undefined);
  }
  const clickable = ['button', 'a', 'input', 'summary', 'label', 'div', 'span', 'li', 'img', 'svg'].includes(target.tag) || /button|link|menuitem|tab|option|checkbox|switch/.test(target.role ?? '');
  if (!clickable) return undefined;
  if (HARMLESS.test(label)) return undefined;
  for (const [kind, words] of WORDS) {
    if (!words.test(label)) continue;
    // "Send" / "Submit" in a sign-in or search form is not a message.
    if (kind === 'send' && form?.hasPassword && !form.hasMessage) continue;
    if (kind === 'send' && /\bsubmit\b/i.test(label) && form && !form.hasMessage && !form.hasRecipients && !form.hasPassword && !form.hasCard)
      return SETTINGS_PATH.test(target.url ?? '') ? verdict('account', 'saves settings') : undefined;
    if (kind === 'send' && /\binvite\b/i.test(label)) return verdict('account', 'invites someone');
    return verdict(kind, `“${label}”`);
  }
  if (form?.hasCard) return verdict('purchase', 'a form with payment card fields');
  if (form?.hasPassword && form.passwordFields > 1) return verdict('account', 'a form that changes a password');
  if (form?.hasRecipients && form.hasMessage) return verdict('send', 'a message form');
  // Saving on a settings page changes the account.
  if (/\b(save|update|apply|confirm|change)\b/i.test(label) && SETTINGS_PATH.test(target.url ?? '')) return verdict('account', 'saves settings');
  const href = String(target.href ?? '');
  if (/\/(delete|remove|destroy|unsubscribe|deactivate)(\/|$|\?)/i.test(href)) return verdict('delete', 'a delete link');
  return undefined;
}
