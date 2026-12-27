# tavya browser extension

Agents of your tavya tasks work in your own browser, in their own tab group, and act freely there. They ask only before borrowing your identity: a site Chrome holds your sign-in data for (cookies other than analytics, stored data), or a sign-in with Google, GitHub… into a site. You say yes once per site (it is then lent to all your tasks; revoke it in the popup); sites with nothing stored open without asking. Chrome, Edge and other Chromium browsers (Manifest V3); no build step.

- Try it: `chrome://extensions` → Developer mode → **Load unpacked** → this folder. Sign in from the toolbar button (open **Server** to point it at a local tavya). The `key` in `manifest.json` gives every unpacked copy the same ID, which tavya's sign-in expects.
- How it works, the protocol and the security review: wiki `features/browser-extension`.
- `lib/policy.js` (which sites ask: `siteAccess`, `ssoTarget`, `signInCookies`) and `lib/sites.json` are also the server's (`src/platform/person-browser.ts`); `lib/commands.js` is also tavya's browser on a person's computer (`src/relay/local-browser.mjs`), which never asks.
- **Give this sign-in** (wiki § Sign-in handover): `lib/session.js` (what a site's sign-in is, also the server's and the task computer's) and `lib/seal.js` (sealing it to the task's computer). `Alt+Shift+Y` opens the popup over the current tab.
- Tests: `npx vitest run tests/extension-identity.test.ts tests/person-browser.test.ts tests/person-browser.browser.test.ts tests/sign-in-handover.test.ts tests/sign-in-handover.browser.test.ts` from the repository root (the last needs `Xvfb` and `xdotool`).
- Store texts: `store/listing.md` (not submitted).
