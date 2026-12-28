/**
 * Which option of a native dropdown (<select>) holds a card's detail (tavya-error 94a3a037240a7e17: Tello asks the
 * expiry as Month 01…12 and Year 2026…2046, and fill_payment_card refused them as "not a text field").
 *
 * The one rule for every card fill: the gateway's into a person's browser, the host's (card-fill.ts) and the helper
 * inside a world, which carries this function as its source (Function.prototype.toString): so it references nothing
 * outside itself and uses only what Node and a browser both have.
 *
 * `options`: the dropdown's options as the page has them ({value, text, disabled?}); `kind`: 'month' (wanted 1–12),
 * 'year' (wanted a four-digit year) or 'text' (a country's two-letter code, or any other text). What a person reads
 * (the option's label) decides before its value, which a page may number from 0; a label that only contains the
 * detail ("03 - March") comes next, then the value. A four-digit year is looked for before its last two digits.
 * Returns `{value}` (the option's own value, to set), or `{error: 'none' | 'ambiguous'}`: never a guess.
 */
export function chooseOption(options, kind, wanted) {
  const words = (text) => String(text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  const whole = (text) => words(text).join(' ');
  /** Each set of what the detail may look like, tried in order: {names, numbers}. */
  const looks = [];
  if (kind === 'month') {
    const month = Number(wanted);
    const names = new Set();
    for (const style of ['long', 'short']) names.add(whole(new Intl.DateTimeFormat('en', { month: style, timeZone: 'UTC' }).format(new Date(Date.UTC(2000, month - 1, 15)))));
    if (month === 9) names.add('sept');
    looks.push({ names, numbers: [month] });
  } else if (kind === 'year') {
    const year = Number(wanted);
    looks.push({ names: new Set(), numbers: [year] }, { names: new Set(), numbers: [year % 100] });
  } else {
    const names = new Set([whole(wanted)]);
    if (/^[a-z]{2}$/i.test(String(wanted))) {
      try { names.add(whole(new Intl.DisplayNames(['en'], { type: 'region' }).of(String(wanted).toUpperCase()))); } catch { /* no region names here */ }
    }
    looks.push({ names, numbers: [] });
  }
  const usable = (Array.isArray(options) ? options : []).filter((option) => option && !option.disabled && typeof option.value === 'string');
  for (const { names, numbers } of looks) {
    const is = (word) => !!word && (names.has(word) || (/^\d+$/.test(word) && numbers.includes(Number(word))));
    const exact = (text) => is(whole(text));
    const contains = (text) => words(text).some(is);
    const tiers = kind === 'text'
      ? [(option) => exact(option.text), (option) => exact(option.value)]
      : [(option) => exact(option.text), (option) => contains(option.text), (option) => exact(option.value), (option) => contains(option.value)];
    for (const tier of tiers) {
      const hits = [...new Set(usable.filter(tier).map((option) => option.value))];
      if (hits.length === 1) return { value: hits[0] };
      if (hits.length > 1) return { error: 'ambiguous' };
    }
  }
  return { error: 'none' };
}

/**
 * The value a card fill sets in a dropdown: the option that shows the detail `write` describes ({kind, wanted, label}:
 * label is the detail's words, "expiry year"). Throws, naming the detail and never its value, when the detail is
 * never a dropdown's (the number, the CVC: no `kind`) or no option, or more than one, shows it.
 */
export function dropdownValue(options, write) {
  if (!write.kind || write.wanted === undefined) throw new Error(`That field is a dropdown: the card’s ${write.label} is typed into a text field.`);
  const chosen = chooseOption(options, write.kind, write.wanted);
  if (chosen.value !== undefined) return chosen.value;
  throw new Error(chosen.error === 'ambiguous'
    ? `More than one of that dropdown’s options could be the card’s ${write.label}: choose it with fill if you know it, or ask the card’s owner to.`
    : `None of that dropdown’s options is the card’s ${write.label}.`);
}
