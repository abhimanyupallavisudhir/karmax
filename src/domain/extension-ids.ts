/**
 * The tavya extension's listed copies' IDs (wiki ops/chrome-web-store): the store assigns one when the item is first
 * uploaded. `chrome` is the listing tavya.io links to (publisher tavya, under the owner's Google account, since
 * 2026-12-27), which Chrome keeps current; `chromeLegacy` is the first listing, unavailable since about 2026-12-21,
 * whose installed copies still sign in but never update (its update URL answers `noupdate`). Pure, so the domain's
 * step words (src/domain/person-devices.ts) and the server's sign-in (src/auth/browser-extension-ids.ts) share it.
 */
export const STORE_EXTENSION_IDS = {
  chrome: 'bpldfmjddhjgnpkhceagkkcnlpkgnjpg',
  chromeLegacy: 'mhonfehplnhlolcnadgcpiablgmdiclc',
} as const;
