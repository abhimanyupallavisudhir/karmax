import { BRAND } from './brand.js';
/**
 * Some characters of a vault value, for sign-ins that ask for them ("enter the 2nd, 4th and 6th digit of your PIN",
 * "the last four digits of your card"): wiki features/blind-use § Bank sign-ins. Pure: the gateway resolves the value,
 * takes these characters and types them; the agent names positions and never gets a character back.
 */

/** A position as fill_credential takes it: 1-based from the start, or `last` / `last-N` from the end. */
export type FillPosition = number | 'last' | `last-${number}`;

/** At most this many positions in one fill (a card number has at most 19 digits). */
export const MAX_POSITIONS = 32;

/** One position: its index from the start (0-based) or from the end (0 = the last). */
export interface Place { fromEnd: boolean; index: number; said: string }

/** The positions an agent gave, checked: 1-based integers, "last" or "last-N"; an error says what is wrong. */
export function parsePositions(given: unknown): Place[] {
  if (!Array.isArray(given) || !given.length) throw new Error('positions is a list such as [2, 4, 6] or ["last-3", "last-2", "last-1", "last"]');
  if (given.length > MAX_POSITIONS) throw new Error(`at most ${MAX_POSITIONS} positions`);
  return given.map((position) => {
    const said = String(position).trim().toLowerCase();
    if (/^\d+$/.test(said) && Number(said) >= 1) return { fromEnd: false, index: Number(said) - 1, said };
    const last = /^last(?:\s*-\s*(\d+))?$/.exec(said);
    if (last) return { fromEnd: true, index: Number(last[1] ?? 0), said: last[1] ? `last-${last[1]}` : 'last' };
    throw new Error(`position ${JSON.stringify(position)} is not 1, 2, 3… (counted from 1) nor "last" or "last-N"`);
  });
}

/**
 * The characters of `value` at those positions, in the order given, counted as a person counts them: every character,
 * except that a number written in groups (a sort code `12-34-56`, a card number `4111 1111 …`) counts its digits only.
 * Refused when one falls outside the value: that it does, never the value, is in the error.
 */
export function charactersAt(value: string, places: Place[], what: string): string[] {
  const chars = Array.from(/^[\d\s-]+$/.test(value) && /\d/.test(value) ? value.replace(/[\s-]/g, '') : value);
  return places.map((place) => {
    const at = place.fromEnd ? chars.length - 1 - place.index : place.index;
    if (at < 0 || at >= chars.length) throw new Error(`the ${what} has no character at position ${place.said}: check which characters the page asks for`);
    return chars[at]!;
  });
}

/** A dropdown's option as a fill's check reads it. */
export interface CharacterOption { value: string; text: string; disabled?: boolean }

/**
 * The option of a dropdown that stands for `text` (a digit or a letter, or a few): its value or its words exactly, else
 * the same letters in any case, else the same number ("07" for 7). Its value, which is what the write sets; undefined
 * when none does (the error never says which character).
 */
export function characterOption(options: CharacterOption[], text: string): string | undefined {
  const usable = options.filter((option) => !option.disabled);
  const wanted = text.trim();
  const plain = (s: string) => s.trim().toLowerCase();
  const number = (s: string) => /^\d+$/.test(s.trim()) ? Number(s.trim()) : undefined;
  const pick = (test: (s: string) => boolean) => usable.find((option) => test(option.value) || test(option.text))?.value;
  return pick((s) => s === text)
    ?? pick((s) => s.trim() === wanted)
    ?? pick((s) => !!wanted && plain(s) === plain(wanted))
    ?? (number(wanted) !== undefined ? pick((s) => number(s) === number(wanted)) : undefined);
}

/**
 * What field `index` of a fill gets (the gateway's /api/vault/fill): the whole value; with positions, its characters at
 * them, all in one field when there is one field, else that field's own; and for a dropdown, the option that stands for
 * it. An error says which position or that no option fits, never a character.
 */
export function fillText(value: string, { places, fields, index, what, options }:
  { places?: Place[]; fields: number; index: number; what: string; options?: CharacterOption[] }): string {
  const text = !places ? value : charactersAt(value, fields === 1 ? places : [places[index]!], what).join('');
  if (!options) return text;
  const option = characterOption(options, text);
  if (option === undefined) throw new Error(`refusing: that dropdown has no option for the ${places ? 'character' : what} asked for: nothing was chosen`);
  return option;
}

/** fill_credential's words on a bank sign-in, the same in every agent's tool list (wiki features/blind-use § Bank sign-ins). */
export const BANK_SIGN_IN_STEPS = 'A bank sign-in, step by step: (1) list_credentials shows the item\'s field names, never their values (e.g. "PIN", "Memorable word", "Customer number", or "card number" and "card expiry" from the card the login names); (2) type the identifier and each whole value with field: "<name>"; (3) when the page asks for some characters ("the 2nd, 4th and 6th digits of your PIN", "the last 4 digits of your card"), read which from the page (that text is not secret) and add positions: [2, 4, 6], with one selector/uid for them all (typed in that order) or one per position (a box or a dropdown each: a dropdown gets the option for its character); (4) press the page\'s own button. You never get characters back, and an error names a position, never a value. Reveal (get_credential) is the last resort.';

/** The `field` parameter of fill_credential. */
export const FILL_FIELD_HELP = 'Default: the item\'s secret (password, secret or privateKey). username; totp types the current one-time code; or any field name list_credentials shows for the item (a PIN, a memorable word, a customer number, "card number", "card expiry"), case-insensitive.';

/** The `positions` parameter of fill_credential. */
export const FILL_POSITIONS_HELP = 'Only these characters of the value, 1-based in the order the page asks: [2, 4, 6]; "last", "last-1"… count from the end (the last 4 digits: ["last-3", "last-2", "last-1", "last"]). In a grouped number (a card number, a sort code) only digits count. Give one selector/uid for them all or one per position.';

/** What a fill on a site the login does not list does (wiki features/login-sites § Adding a site): the tools say it. */
export const SITE_NOT_LISTED_NOTE = `A field on a site the login does not list (or a login with no sites) is refused, and ${BRAND} itself asks to add that site to the login (needs_approval, code site_not_listed): do not ask for it in a message or put a step for it on your Status card; you are resumed with the answer, then fill again.`;
