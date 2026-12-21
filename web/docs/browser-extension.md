# Agents in your own browser

The tavya extension lets your agents work in your own browser — Chrome, Edge, Brave or another Chromium browser — with the sign-ins you already have, on your own connection.

It is in Early access: turn it on in **Organization settings → Advanced → Early access**.

## Install

[Add it to Chrome from the Chrome Web Store](https://chromewebstore.google.com/detail/tavya/mhonfehplnhlolcnadgcpiablgmdiclc); in Edge, allow extensions from other stores when it asks. Then sign in from its toolbar button. Chrome keeps it up to date.

Or [download it](/download/browser-extension.zip), unzip it, open `chrome://extensions` (Edge: `edge://extensions`), turn on **Developer mode** and choose **Load unpacked** with the `tavya-extension` folder. A copy loaded this way doesn't update itself. To move to the store's copy, remove this one in `chrome://extensions`, add the store's, and sign in again.

If you switch networks or a VPN, the extension notices within a minute and reconnects by itself; agents that needed your browser meanwhile carry on once it's back.

## What agents can do

- **Their own tab group.** Each task's agent works in tabs it opens, grouped as “tavya #42” in a window of their own. It never reads your other tabs, your history, bookmarks or saved passwords.
- **Sites.** Agents use sites you have not blocked. Email, banking, payments, password managers, government, sign-in, tax and health sites ask you each, even under a site you allowed. To be asked about every new site, choose **Other sites: Ask me first** in **Profile → Personal → Browser**.
- **They ask before it matters.** Paying (Place order, Pay, a card number, once per checkout) and changing your password, email, phone, two-step sign-in, keys, members or an app's access wait for your **Allow once**. A spend you already approved for that task and site counts. On sensitive sites, sending, posting, deleting and uploading ask too. On other sites they run without asking and show in the log; choose **Actions on ordinary sites: Ask first** to be asked. Signing in or up never asks.
- **Saved logins, unseen.** An agent can type a login from your tavya vault into a page in its tab without ever seeing it: only on that login's own site, and only logins you can see yourself.
- **One click stops them.** **Stop agents** in the extension, or in **Profile → Personal → Browser**, stops every agent in all your browsers. Chrome shows “started debugging this browser” while an agent works.
- **A log of what happened**: which task used which site and what it did there — never what the pages said — in the extension and in Profile.

## Give a task one site's sign-in

On a site, open the extension and choose **Give this sign-in to an agent**: the task's own browser is signed in to that site as you. The extension reads that one site only for that moment, and the copy is deleted when the task ends. Take it back any time in the extension or in Profile.

What the extension keeps and sends: [Privacy Policy § Browser extension](/legal/privacy).
