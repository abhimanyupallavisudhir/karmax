# Store listing: tavya browser extension

What to paste into the Chrome Web Store Developer Dashboard and Microsoft Partner Center (Edge Add-ons). Each field is the fenced block under its heading; the number in the heading is the store's limit in characters, checked by `tests/person-browser.test.ts`. How to publish and update it: wiki `ops/chrome-web-store`. Nothing is submitted in the organization's name without the CEO's yes.

Rules for these words: say only what the extension does today; no other companies' trademarks beyond saying which browsers it runs in.

## Package

`npx tsx scripts/extension-store-zip.ts` → `tavya-extension-<version>.zip`: the files at the zip's root, the manifest without its `key` (a store gives its listing an ID of its own; that ID goes into `STORE_EXTENSION_IDS` in `src/auth/browser-extension-ids.ts`, or its sign-in is refused). Bump `version` in `manifest.json` for every upload.

## Store listing

### Name (75)

```
tavya
```

### Summary (132)

```
Your tavya agents work in your own browser, in their own tab group, and ask before sensitive sites, payments and account changes.
```

### Category and language

Chrome Web Store: **Productivity → Workflow & Planning**, English. Edge: **Productivity**.

### Graphics

- Icon: `browser-extension/icons/128.png` (128×128).
- Screenshots (1280×800, in this order): `store/screenshots/1-agent-tab-group.png` (the agent's tab group and the popup), `2-allow-site.png` (a new site asks first), `3-ask-before-buying.png` (a purchase waits for "Allow once"), `4-sites-and-activity.png` (sites, activity, Stop). Small promo tile: `store/screenshots/promo-tile-440x280.png`. Re-shoot: `tests/extension-store-screens.browser.test.ts` (its header has the command).

### URLs

- Homepage: https://tavya.io/docs/browser-extension
- Support: https://tavya.io/docs/browser-extension (questions: hello@tavya.io)
- Privacy policy: https://tavya.io/legal/privacy (§ Browser extension)

### Description (16000)

```
tavya agents do work for you: research, sign-ups, forms, orders, admin. Some of it needs your own browser, the one already signed in to your accounts. This extension lets them use it, safely.

• Their own tab group. Each task's agent works only in tabs it opens itself, grouped as “tavya #42” in a window of their own. It never reads your other tabs, your history, bookmarks or saved passwords.

• Sensitive sites ask first. Email, banking, payments, password managers, government, sign-in, tax and health sites each ask you, on the task in tavya, even under a site you allowed. Other sites are open to your agents unless you choose “Ask me first” or block them.

• They ask before it matters. Paying (the one step that places an order), changing a password, email, two-step sign-in or who has access, and closing an account wait for your “Allow once”. On sensitive sites, sending, posting, deleting and uploading ask too; on other sites only if you set “Actions on ordinary sites” to “Ask first”.

• Visible, and one click stops it. Chrome shows its “started debugging this browser” bar while an agent works, the badge counts the agents' tabs, and Stop agents ends everything at once.

• A log of what happened: which task used which site and what it did there, never what the pages said.

• Give one site's sign-in to a task. On a site, choose “Give this sign-in to an agent”: the browser asks you to let the extension read that one site, it copies only that site's cookies and the page's storage, and gives the permission back at once. The copy is locked so only that task's computer can open it, and is deleted when the task ends.

Requires a tavya account (tavya.io); the extension is in Early access there. Nothing listens on your computer: the extension keeps one connection to tavya, only while you are signed in.
```

## Privacy practices (Chrome)

### Single purpose (1000)

```
Lets the user's own tavya agents operate web pages in tabs the extension opens for them, on sites the user allows, with the user's approval before consequential actions.
```

### Permission justifications (1000 each)

#### debugger (1000)

```
The extension's single purpose is to let the user's agents operate web pages, and only the debugger API gives what that needs: it reads the page agents work on (accessibility tree, screenshot, console errors), clicks and types with trusted input events, attaches files the user approved to file inputs, and blocks navigation to sites the user has not allowed before the page loads (Fetch). It attaches only to tabs the extension itself opened for an agent's task (and pop-ups those tabs open), grouped and labelled so the user sees them; never to the user's own tabs. It detaches after two idle minutes and at once when the user presses Stop agents, so Chrome's "started debugging this browser" bar shows exactly while an agent works. It runs no code from the network: the only scripts it evaluates are fixed functions in the package.
```

#### tabGroups (1000)

```
Puts each task's tabs in a group of their own, labelled with the task ("tavya #42"), so the user sees exactly which tabs agents use.
```

#### downloads (1000)

```
Cancels and erases a download that an agent's tab starts on a site where the user has not allowed downloads. It does not read or keep the user's download history: it remembers a download's address for ten seconds, only to recognise one that an agent's click started.
```

#### identity (1000)

```
Signs the extension in to the user's tavya account through the browser's own sign-in window (OAuth 2.0 with PKCE, chrome.identity.launchWebAuthFlow).
```

#### storage (1000)

```
Keeps on the user's computer the tavya sign-in token, which tabs belong to which task, the user's site settings and the extension's own activity log (the last 300 entries).
```

#### alarms (1000)

```
Reconnects to tavya after the browser sleeps, and detaches the debugger from agent tabs left idle.
```

#### activeTab (1000)

```
When the user opens the popup, shows the current tab's site so the user can allow or block it for agents there, or give its sign-in to one of their tasks.
```

#### cookies (optional) (1000)

```
Requested only when the user clicks "Give this sign-in to an agent" on a site, together with access to that one site, and removed right after: reads that site's cookies so the user's chosen task can be signed in to it. Never other sites'.
```

#### scripting (optional) (1000)

```
Requested with cookies at the same click: reads the storage (localStorage, sessionStorage, IndexedDB) of the page the user is on, for the same sign-in. Removed right after.
```

#### Host permissions (optional) (1000)

```
None are granted at install. Only the one site the user gives a sign-in for is requested, at that click, and removed right after; "*://*/*" is declared as optional so that any site the user chooses can be requested.
```

### Remote code

**No, I am not using remote code.** All JavaScript ships in the package; pages are driven through the debugger with fixed functions from the package.

### Data usage

- Collected: **Authentication information** (the tavya sign-in token, kept on the device; only when the user gives a site's sign-in to a task, that site's cookies and storage, encrypted to that task's computer; and logins from the user's own tavya vault that an agent has typed into a page of its tab, received from tavya and held in memory for that one fill, never stored or sent anywhere) and **Website content** (text, screenshots and console of the pages agents open in their own tabs, sent to the user's own tavya task).
- Not collected: personally identifiable information, health, financial and payment information, personal communications, location, web history (the extension never reads the user's history; its log holds only the site names of agents' own actions), user activity.
- Certify all three: not sold or transferred to third parties outside the approved use cases; not used or transferred for purposes unrelated to the single purpose; not used to determine creditworthiness or for lending.

### Test instructions

```
Sign in at tavya.io with this account (its organization has Early access on). Open the extension, click "Sign in to tavya", sign in, click Allow. In tavya, open the project "Website" and run a new task: "Open example.com in my browser and tell me its title." Its computer takes a few minutes to start. On the card asking for example.com, click "Allow site". The agent's tab opens in a group "tavya #N" in its own window; the popup shows it, Stop agents and Activity. It answers "Example Domain".
```

## Distribution

- Visibility: **Unlisted** while the extension is in Early access (installable from tavya.io/download and the store link; not in search), then **Public**.
- Regions: all. Price: free.
- Trader declaration (EU Digital Services Act): **trader** — tavya is a commercial service. The store shows the trader's name, address, email and phone to EU users; which ones: wiki `ops/chrome-web-store`.

## Edge Add-ons notes for certification

```
Sign in with a tavya account (tavya.io). To see it work: in tavya, create a task asking an agent to open a site in "my browser"; a card on the task asks you to allow the site. The extension's popup shows the agents' tab groups and a Stop button.
```
