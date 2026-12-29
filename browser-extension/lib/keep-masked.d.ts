/** The in-page guard keeping a typed secret masked (keep-masked.js); called with `this` = the filled field. `only`: guard
 *  that field alone, from screenshots and the accessibility tree (a character's box, a dropdown a secret chose). */
export function KEEP_MASKED(this: Element, value: string, only?: boolean): { guarded: boolean };
