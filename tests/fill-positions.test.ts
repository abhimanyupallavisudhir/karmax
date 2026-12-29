// Some characters of a vault value, for sign-ins that ask for them (src/domain/fill-positions.ts; wiki features/blind-use
// § Bank sign-ins): which characters, counted as a person counts them, and which dropdown option stands for one.
import { describe, expect, it } from 'vitest';
import { characterOption, charactersAt, fillText, parsePositions } from '../src/domain/fill-positions.js';

describe('positions', () => {
  it('takes 1-based numbers (or their digits as text), "last" and "last-N"', () => {
    expect(parsePositions([2, '4', 6]).map((place) => [place.fromEnd, place.index])).toEqual([[false, 1], [false, 3], [false, 5]]);
    expect(parsePositions(['last', 'LAST-1', 'last - 3']).map((place) => [place.fromEnd, place.index, place.said])).toEqual([[true, 0, 'last'], [true, 1, 'last-1'], [true, 3, 'last-3']]);
  });

  it('refuses anything else, saying what it takes', () => {
    for (const bad of [[], [0], [-1], [1.5], ['second'], 'not a list', [null]]) expect(() => parsePositions(bad), JSON.stringify(bad)).toThrow(/position|positions is a list/);
    expect(() => parsePositions(Array.from({ length: 33 }, (_, i) => i + 1))).toThrow(/at most 32/);
  });
});

describe('the characters at them', () => {
  it('in the order given, from the start or the end', () => {
    expect(charactersAt('394817', parsePositions([2, 4, 6]), 'PIN')).toEqual(['9', '8', '7']);
    expect(charactersAt('Kensington', parsePositions([1, 3, 'last']), 'word')).toEqual(['K', 'n', 'n']);
    expect(charactersAt('394817', parsePositions([6, 2]), 'PIN')).toEqual(['7', '9']);
  });

  it('a number written in groups counts its digits only: a card’s last four, a sort code’s third', () => {
    expect(charactersAt('4111 1111 1111 1234', parsePositions(['last-3', 'last-2', 'last-1', 'last']), 'card number').join('')).toBe('1234');
    expect(charactersAt('12-34-56', parsePositions([3]), 'sort code')).toEqual(['3']);
    // A word with a space or a hyphen in it is a word: every character counts.
    expect(charactersAt('blue-sky', parsePositions([5]), 'word')).toEqual(['-']);
  });

  it('refuses a position the value lacks, naming the position and never the value', () => {
    let error = '';
    try { charactersAt('394817', parsePositions([2, 7]), 'PIN'); } catch (e) { error = (e as Error).message; }
    expect(error).toBe('the PIN has no character at position 7: check which characters the page asks for');
    expect(() => charactersAt('12', parsePositions(['last-2']), 'PIN')).toThrow(/position last-2/);
  });
});

describe('a dropdown’s option for a character', () => {
  const letters = [{ value: '', text: '-' }, ...'abc'.split('').map((letter) => ({ value: `opt-${letter}`, text: letter.toUpperCase() }))];
  it('by value or words, then in any case, then as the same number', () => {
    expect(characterOption([{ value: '7', text: 'Seven' }], '7')).toBe('7');
    expect(characterOption(letters, 'b')).toBe('opt-b');
    expect(characterOption([{ value: '07', text: '07' }, { value: '17', text: '17' }], '7')).toBe('07');
    expect(characterOption([{ value: 'x', text: 'x', disabled: true }], 'x')).toBeUndefined();
    expect(characterOption(letters, 'z')).toBeUndefined();
  });

  it('fillText: the whole value, some characters in one field or one per field, or a dropdown’s option', () => {
    const places = parsePositions([2, 4]);
    expect(fillText('394817', { fields: 1, index: 0, what: 'PIN' })).toBe('394817');
    expect(fillText('394817', { places, fields: 1, index: 0, what: 'PIN' })).toBe('98');
    expect(fillText('394817', { places, fields: 2, index: 1, what: 'PIN' })).toBe('8');
    expect(fillText('Kensington', { places: parsePositions([1]), fields: 1, index: 0, what: 'word', options: [...letters, { value: 'k', text: 'k' }] })).toBe('k');
    expect(() => fillText('Kensington', { places: parsePositions([1]), fields: 1, index: 0, what: 'word', options: letters }))
      .toThrow('refusing: that dropdown has no option for the character asked for: nothing was chosen');
  });
});
