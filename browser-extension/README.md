# tavya browser extension

Agents of your tavya tasks work in your own browser: in their own tab group, asking before sensitive sites (email, banking, sign-in…) and before they send, buy, delete, post or change an account. Chrome, Edge and other Chromium browsers (Manifest V3); no build step.

- Try it: `chrome://extensions` → Developer mode → **Load unpacked** → this folder. Sign in from the toolbar button (open **Server** to point it at a local tavya). The `key` in `manifest.json` gives every unpacked copy the same ID, which tavya's sign-in expects.
- How it works, the protocol and the security review: wiki `features/browser-extension`.
- `lib/policy.js` and `lib/sites.json` are also the server's (`src/platform/person-browser.ts`); `lib/classify.js` decides which actions ask first.
- **Give this sign-in** (wiki § Sign-in handover): `lib/session.js` (what a site's sign-in is, also the server's and the task computer's) and `lib/seal.js` (sealing it to the task's computer). `Alt+Shift+Y` opens the popup over the current tab.
- Tests: `npx vitest run tests/person-browser.test.ts tests/person-browser.browser.test.ts tests/sign-in-handover.test.ts tests/sign-in-handover.browser.test.ts` from the repository root (the last needs `Xvfb` and `xdotool`).
- Store texts: `store/listing.md` (not submitted).
