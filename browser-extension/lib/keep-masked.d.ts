/** The in-page guard keeping a typed secret masked (keep-masked.js); called with `this` = the filled field. */
export function KEEP_MASKED(this: Element, value: string): { guarded: boolean };
