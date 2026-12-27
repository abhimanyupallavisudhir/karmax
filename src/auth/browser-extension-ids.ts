import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * The tavya browser extension's IDs (wiki features/browser-extension § Sign-in):
 * its sign-in returns to `https://<id>.chromiumapp.org/signed-in`, so only
 * these extensions can sign in as the `tavya-browser` client. The unpacked
 * extension's ID follows from the public key in its manifest (stable for every
 * install from tavya.io/download); the Chrome Web Store and Edge Add-ons give
 * listed copies IDs of their own: STORE_EXTENSION_IDS, and any more (a test
 * listing, another store) named in KARMAX_BROWSER_EXTENSION_IDS.
 */
export function extensionIdFromKey(publicKeyBase64: string): string {
  const hex = crypto.createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');
}

/**
 * The listed copies' IDs (wiki ops/chrome-web-store): the store assigns one when the item is first uploaded.
 * `chrome` is the listing tavya.io links to (publisher tavya, under the owner's Google account, since
 * 2026-12-27); `chromeLegacy` is the first listing, unavailable since about 2026-12-21, whose installed
 * copies still sign in.
 */
export const STORE_EXTENSION_IDS = {
  chrome: 'bpldfmjddhjgnpkhceagkkcnlpkgnjpg',
  chromeLegacy: 'mhonfehplnhlolcnadgcpiablgmdiclc',
} as const;

let bundled: string | undefined | null = null;
export function bundledExtensionId(): string | undefined {
  if (bundled !== null) return bundled;
  try {
    const manifest = JSON.parse(fs.readFileSync(new URL('../../browser-extension/manifest.json', import.meta.url), 'utf8')) as { key?: string };
    bundled = manifest.key ? extensionIdFromKey(manifest.key) : undefined;
  } catch { bundled = undefined; }
  return bundled;
}

export function browserExtensionIds(): string[] {
  const listed = (process.env.KARMAX_BROWSER_EXTENSION_IDS ?? '').split(',').map((id) => id.trim()).filter((id) => /^[a-p]{32}$/.test(id));
  return [...new Set([bundledExtensionId(), ...Object.values(STORE_EXTENSION_IDS), ...listed].filter((id): id is string => !!id))];
}

export const browserRedirectUris = () => browserExtensionIds().map((id) => `https://${id}.chromiumapp.org/signed-in`);
