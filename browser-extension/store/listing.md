# Store listing: tavya browser extension

What to paste into the Chrome Web Store Developer Dashboard and Microsoft Partner Center (Edge Add-ons). Each field is the fenced block under its heading; the number in the heading is the store's limit in characters, checked by `tests/person-browser.test.ts`. Not submitted: listing it publishes under the owner's name, so the CEO approves first (wiki features/browser-extension § Distribution).

Rules for these words: say only what the extension does today; no other companies' trademarks beyond saying which browsers it runs in.

## Both stores

### Name (75)

```
tavya
```

### Summary (132)

```
Let your tavya agents work in your own browser: their own tab group, only sites you allow, and they ask before they send or buy.
```

### Category

Chrome Web Store: **Productivity → Workflow & Planning**. Edge: **Productivity**.

### URLs

- Homepage: https://tavya.io/download#in-your-browser
- Support: https://tavya.io/docs
- Privacy policy: https://tavya.io/legal/privacy (§ Browser extension)

### Description (16000)

```
tavya agents do work for you: research, sign-ups, forms, orders, admin. Some of it needs your own browser — the one already signed in to your accounts, on your own connection, past the 2FA and CAPTCHAs a cloud browser trips over. This extension lets them use it, safely.

• Their own tab group. Each task's agent works in tabs it opens itself, grouped and labelled “tavya #42” in a window of their own. It never touches, reads or even sees your other tabs, your history, bookmarks or saved passwords.

• Only sites you allow. Every new site asks you first, on the task in tavya. Email, banking, payments, password managers, government and sign-in sites stay blocked until you allow each one yourself. tavya itself is never open to agents.

• They ask before it matters. Sending a message, buying or paying, deleting, changing account or security settings, posting publicly and uploading a file wait for your “Allow once”. On a site you choose, your tavya authorized agent can approve instead.

• Visible, and one click stops it. The extension's badge counts the agents' tabs, Chrome shows its “started debugging” bar while an agent works, and Stop agents ends everything at once, in every browser you signed in.

• A log of what happened. Which task used which site and what it did — never what the pages said — in the extension and on your tavya profile.

• Downloads off unless you turn them on for a site. Page text is passed to agents as the site's words, never as instructions to them.

• Give one site's sign-in to a task. When an agent should work in its own browser as you, give it the site you are on: the browser asks you to let the extension read that one site, copies only its cookies and the page's storage, and lets go of the permission at once. For one task, the copy is locked in your browser so that only that task's computer can open it; it is deleted when the task ends, and you can take it back any time.

Sign in with your tavya account from the toolbar button. Nothing listens on your computer: the extension keeps one connection to tavya, and only while you are signed in.
```

### Single purpose (Chrome)

```
Lets the user's own tavya agents operate web pages in tabs the extension opens for them, on sites the user allows, with the user's approval before consequential actions.
```

### Permission justifications (Chrome)

| Permission | Justification (paste) |
| --- | --- |
| `debugger` | Drives only the tabs the extension opened for the user's agents: reads their page (accessibility tree, screenshot, console), clicks and types with trusted input, and blocks navigation to sites the user has not allowed before the page loads. Never attached to the user's own tabs; detached while idle and when the user stops agents. |
| `tabGroups` | Puts each task's tabs in a group of their own, labelled with the task, so the user sees exactly which tabs agents use. |
| `downloads` | Cancels downloads that an agent's tab starts on sites where the user has not allowed downloads. It does not read the user's download history. |
| `identity` | Signs the extension in to the user's tavya account through the browser's own sign-in window (OAuth with PKCE). |
| `storage` | Keeps the sign-in token, the user's site settings and the local activity log on the computer. |
| `alarms` | Reconnects to tavya after the browser sleeps, and detaches idle agent tabs. |
| `activeTab` | Shows the current tab's site in the popup when the user opens it, so they can allow or block it there, or give its sign-in to one of their tasks. |
| `cookies` (optional) | Asked only when the user clicks "Give this sign-in" on a site, together with access to that one site, and removed right after: reads that site's cookies so the user's chosen task can be signed in to it. Never other sites'. |
| `scripting` (optional) | Asked with `cookies` at the same click: reads the site's storage (localStorage, sessionStorage, IndexedDB) on the page the user is on, for the same sign-in. Removed right after. |
| Host permissions (optional, `*://*/*` declared) | Only the one site the user gives a sign-in for is ever requested, at that click, and removed right after; nothing is granted at install. |
| Remote code | None: all code ships in the package. |

### Data usage (Chrome "Privacy practices")

- Collected: **Website content** (text, screenshots and console of the pages agents open, sent to the user's tavya tasks, only in the agents' own tabs) and **Authentication information** (the tavya sign-in token, kept on the device; and, only when the user gives one site's sign-in to a task, that site's cookies and storage, encrypted to that task's computer). Web history: no — only the site names of agents' actions are logged, for the user.
- Certify: not sold to third parties; not used or transferred for purposes unrelated to the single purpose; not used to determine creditworthiness or for lending.

### Edge Add-ons notes for certification

```
Sign in with a tavya account (tavya.io). To see it work: in tavya, create a task asking an agent to open a site in "my browser"; a card on the task asks you to allow the site. The extension's popup shows the agents' tab groups and a Stop button.
```

## Screenshots (1280×800, up to 5)

From `KARMAX_SHOTS=<dir> npx vitest run tests/person-browser.browser.test.ts`: the popup while an agent works (`popup-working`), the site card and the “Place order” card on the task (`card-site`, `card-place-order`), Profile → Personal → Browser (`profile-browser`), the consent page (`consent`). Place each on a 1280×800 canvas before uploading.

## Submitting (after the CEO's yes)

1. Chrome: register a developer account at https://chrome.google.com/webstore/devconsole (one-time US$5, in the owner's or the company's name), verify the publisher email, and upload the zip from `https://tavya.io/download/browser-extension.zip` **with the `key` line removed from `manifest.json`** (the store gives the listing its own ID and key). Fill the fields above and submit for review.
2. Edge: Partner Center → Edge program (free), upload the same keyless zip, fill the fields above.
3. Put each store's extension ID into the server's `KARMAX_BROWSER_EXTENSION_IDS` (comma-separated) before people install from the store: its sign-in returns to `https://<id>.chromiumapp.org/`.
