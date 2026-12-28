// tavya-error 94a3a037240a7e17 (2026-12-28): Tello's checkout asks the card's expiry in two native dropdowns
// (Month 01…12, Year 2026…2046), and fill_payment_card refused them ("That element is not a text field."). A card
// fill now picks the dropdown's option itself: chooseOption is the one rule, used by the gateway (a person's browser),
// the host path and the helper inside a world. What a person reads (an option's label) decides before its value,
// which a page may number from 0.
import { describe, expect, it } from 'vitest';
import { chooseOption } from '../src/autonomy/card-option.mjs';
import { cardFieldValue } from '../src/autonomy/card-fill.js';

const options = (labels: Array<string | [string, string]>) =>
  labels.map((label) => Array.isArray(label) ? { value: label[0], text: label[1] } : { value: label, text: label });
const months = (labels: (m: number) => string | [string, string]) => [{ value: '', text: 'Month' }, ...options(Array.from({ length: 12 }, (_, i) => labels(i + 1)))];
const years = (from: number, labels: (y: number) => string | [string, string] = String) => [{ value: '', text: 'Year' }, ...options(Array.from({ length: 21 }, (_, i) => labels(from + i)))];

describe('chooseOption: the option of a card dropdown', () => {
  it('Tello: Month 01…12 and Year 2026…2046', () => {
    expect(chooseOption(months((m) => String(m).padStart(2, '0')), 'month', 3)).toEqual({ value: '03' });
    expect(chooseOption(years(2026), 'year', 2031)).toEqual({ value: '2031' });
  });

  it('a month by number, name or both, whatever its value', () => {
    expect(chooseOption(months((m) => [String(m), String(m)]), 'month', 12)).toEqual({ value: '12' });
    const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    // Values numbered from 0: the label a person reads decides, never the value.
    expect(chooseOption(months((m) => [String(m - 1), names[m - 1]!]), 'month', 3)).toEqual({ value: '2' });
    expect(chooseOption(months((m) => [`m${m}`, names[m - 1]!.slice(0, 3) + '.']), 'month', 9)).toEqual({ value: 'm9' });
    expect(chooseOption(months((m) => [String(m), `${String(m).padStart(2, '0')} - ${names[m - 1]}`]), 'month', 1)).toEqual({ value: '1' });
    // Labels in another language: the value says it.
    const french = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
    expect(chooseOption(months((m) => [String(m).padStart(2, '0'), french[m - 1]!]), 'month', 8)).toEqual({ value: '08' });
  });

  it('a year in four or two digits', () => {
    expect(chooseOption(years(26, (y) => [String(2000 + y), String(y)]), 'year', 2032)).toEqual({ value: '2032' });
    expect(chooseOption(years(2026, (y) => [String(y - 2026), String(y)]), 'year', 2030)).toEqual({ value: '4' });
  });

  it('a country by code or English name', () => {
    const countries = options([['', 'Country'], ['US', 'United States'], ['GB', 'United Kingdom'], ['IN', 'India']]);
    expect(chooseOption(countries, 'text', 'US')).toEqual({ value: 'US' });
    expect(chooseOption(options([['840', 'United States'], ['826', 'United Kingdom']]), 'text', 'us')).toEqual({ value: '840' });
    expect(chooseOption(options([['us', 'United States of America']]), 'text', 'US')).toEqual({ value: 'us' });
  });

  it('none, or more than one, is said rather than guessed; a disabled option is never chosen', () => {
    expect(chooseOption(years(2026), 'year', 2050)).toEqual({ error: 'none' });
    expect(chooseOption(options(['2030', '30']), 'year', 2030)).toEqual({ value: '2030' });
    expect(chooseOption(options([['a', '03'], ['b', '3']]), 'month', 3)).toEqual({ error: 'ambiguous' });
    expect(chooseOption([{ value: '03', text: '03', disabled: true }], 'month', 3)).toEqual({ error: 'none' });
    expect(chooseOption([], 'month', 3)).toEqual({ error: 'none' });
  });
});

describe('cardFieldValue: what a card fill writes into a field', () => {
  it('the typed text into a text field, the chosen option into a dropdown', () => {
    expect(cardFieldValue({ attributes: {} }, { text: '03', kind: 'month', wanted: 3, label: 'expiry month' })).toBe('03');
    expect(cardFieldValue({ attributes: {}, options: years(2026) }, { text: '31', kind: 'year', wanted: 2031, label: 'expiry year' })).toBe('2031');
  });

  it('says which detail no option matched, never the card’s value', () => {
    expect(() => cardFieldValue({ attributes: {}, options: years(2040) }, { text: '31', kind: 'year', wanted: 2031, label: 'expiry year' }))
      .toThrow(/None of that dropdown’s options is the card’s expiry year/);
    try { cardFieldValue({ attributes: {}, options: years(2040) }, { text: '31', kind: 'year', wanted: 2031, label: 'expiry year' }); } catch (error) {
      expect(String(error)).not.toMatch(/2031/);
    }
    // The number and CVC are never a dropdown's.
    expect(() => cardFieldValue({ attributes: {}, options: options(['1']) }, { text: '4242', label: 'number' })).toThrow(/is a dropdown/);
  });
});
