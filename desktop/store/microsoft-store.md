# Microsoft Store submission: tavya (Windows)

Everything Partner Center asks for the first submission of the MSIX (`tavya.tavya`, Store ID `9N2M2T8X46HM`, publisher `CN=5939345C-CF2A-419A-829D-A05F53AFA114`). **A submission needs the CEO's yes, each time.** Each pasted field is the fenced block under its heading; the number in a heading is Partner Center's limit in characters (`tests/store-listing.test.ts`). Screenshots: `screenshots/` (16:9, at least 1366×768). Logos: `logos/`. Reserved name expires unless a first submission is made by about **2027-03-18**.

Rules for these words: what the Windows app does today, no other companies' trademarks in search terms, no prices.

## Store listing (English, United States)

### Product name

`tavya` (the reserved name; Partner Center fills it in).

### Description (10000)

```
tavya is the agentic to-do list that finishes itself. You write tasks; AI agents do them, each on its own cloud computer. They ask you when they need a decision, and you review what they did before it lands.

WHAT AGENTS DO
• Code: change a repository, run the tests, open a pull request.
• Accounts: sign up for services, log in and fill in forms, within limits you set.
• Research: read, compare and write up what they found.

YOU STAY IN CHARGE
An agent asks you only at real decision points: a question it can't answer, an approval, spending above a task's budget. At Review you see the result and the changes, and decide whether it lands. Passwords, payment cards and connected apps reach a task only if you allow it.

ON WINDOWS
• tavya in File Explorer: add a project and its files appear in File Explorer's navigation pane. Files download only when you open them; choose "Always keep on this device" for what you need offline. Edits, new files, renames and deletes you make there go back to the project, where your agents see them.
• Ask from anywhere: Ctrl+Alt+Space opens Ask over whatever you're doing (change it in Profile).
• Notifications when an agent needs you or a task is ready for review, and a dot on the tray icon while something waits for you.
• Dictate tasks and replies.
• Open at login, waiting in the tray (off until you turn it on).

You need a tavya account (free to create at tavya.io). Agents run on tavya's cloud computers and the AI models your organization chooses; the app is the same console as the website, plus what a browser tab can't do.
```

### Short description (1000)

```
The agentic to-do list: AI agents do your tasks and ask you when they need a decision. Your projects' files in File Explorer, Ask from anywhere, notifications.
```

### What's new in this version (1500)

```
First release in the Microsoft Store: tavya in File Explorer, Ask from anywhere, notifications and Open at login.
```

### Product features (200 each, up to 20)

```
AI agents do your tasks, each on its own cloud computer
You review what an agent did before it lands
A project's files in File Explorer, downloaded only when opened
Edits made in File Explorer go back to the project
Ask from anywhere with Ctrl+Alt+Space
Notifications when an agent needs a decision
Dictate tasks and replies
```

### Search terms (7 terms, 30 each, 21 words in all)

```
to-do list
ai agents
task manager
coding agent
file sync
automation
productivity
```

### Copyright and trademark info (200)

```
© 2026 tavya
```

### Developed by (255)

```
tavya
```

### Additional system requirements (200)

```
Internet connection; a tavya account.
```

### Screenshots (Desktop, ≥ 1366×768, up to 10)

In this order, with captions:

| File | Caption (200) |
| --- | --- |
| `screenshots/1-file-explorer.png` | A project's files in File Explorer: downloaded only when opened |
| `screenshots/2-for-me.png` | Everything that waits for you, in one list |
| `screenshots/3-files.png` | Add a project to File Explorer from its Files |
| `screenshots/4-review.png` | Review what an agent did before it lands |
| `screenshots/5-ask.png` | Ask from anywhere with Ctrl+Alt+Space |

`1-file-explorer.png` (1366×768) is shot on Windows by `desktop.yml` (a manual run's `store_screens`, or "[store]" in a pull request's title; `tests/store-screens.windows.test.ts`) from the invented demo organization; the others by `tests/store-screens.browser.test.ts` (the console as the Windows app shows it, 1920×1080).

### Store logos

`logos/box-art-2160.png` (1:1 box art, 2160×2160) and `logos/poster-art-1440x2160.png` (2:3 poster art), rendered by `scripts/render-brand-assets.cjs` like the MSIX's tiles. Without them Windows shows the package's Store logo, which is small.

## Properties

- **Category**: Productivity (no subcategory).
- **Privacy policy URL**: https://tavya.io/legal/privacy (§ Desktop app covers Windows, File Explorer and the Store copy from version `2026-12-18.2`).
- **Website**: https://tavya.io
- **Support contact info**: https://tavya.io/docs (and hello@tavya.io)
- **Product declarations**: "This product allows users to make purchases, but does not use the Microsoft Store commerce system" — **tick it** (Plan & billing in the app uses tavya's own checkout, as on the website; Store Policy 10.8.1 allows a non-game app its own commerce when declared). "Depends on non-Microsoft drivers or NT services" — no. "Tested to meet accessibility guidelines" — no. Backups to OneDrive and install on alternate drives — default.
- **System requirements**: Windows 10 version 1809 (build 17763) or later, x64 (Windows 11 on Arm runs it emulated); internet.

## Age rating (IARC questionnaire)

Answered 2026-12-27 (IARC 10.4): App type **All Other App Types**. Downloaded content with sex, violence or language: No. User Content Sharing: users interact or exchange content **Yes**; shared user content is the primary source of content **Yes** (a project's tasks, files and messages are its members' and agents'); public sharing of nudity or graphic violence No; block users Yes; report users No; chat moderation No; limited to invited friends **Yes** (only members of the same organization). Online content not in the package: Yes, with violence, sexuality, language and drugs all No. Age-restricted products: No. Location shared with other users: No. Digital purchases: **Yes** (plans and credit, tavya's own checkout); random items (loot boxes): No. Cash rewards: No. Browser or search engine: No. News or educational: No. Ratings board or physical media: No.

Result: **IARC 12+**, ESRB **Teen**, PEGI **!** (Parental Guidance), USK 12, Microsoft 12+, with "Users Interact" and "In-App Purchases". The 12+ comes from "user content is the primary source": a 3+ rating would need answering that No.

## Pricing and availability

- **Price**: Free. No free trial, no sale.
- **Markets**: all markets (the default).
- **Visibility**: Public, discoverable in the Store.
- **Publish**: as soon as it passes certification.
- **Organizational licensing**: default (allowed).

## Packages

- `tavya-<version>-x64.appx`, attached to the GitHub release `desktop-v<version>` (the `tavya-desktop-msix` artifact of the release run; tavya.io/download never links it) (version 4 parts, last 0, as the Store requires: electron-builder writes `<version>.0`). Device family: Windows 10/11 Desktop, from `MinVersion 10.0.17763.0`.
- Partner Center checks the package's identity against the reservation; CI already checks the family name `tavya.tavya_2jxewnp7h4kfp`.

## Capabilities and extensions

The MSIX declares exactly these (read from the built AppxManifest.xml; `desktop.yml` prints it and fails if any is added, so this table and the package agree):

| Declared | Why | Certification risk |
| --- | --- | --- |
| Capability `runFullTrust` (restricted) | Every desktop (Win32) app packaged as MSIX needs it; electron-builder always adds it. | Low: the standard for packaged desktop apps; Partner Center asks for the text below. |
| `windows.startupTask` `tavyaFiles` (enabled; shown as "tavya") | Starts `tavya-files.exe` at sign-in so files in File Explorer open even before the app is opened; it exits at once when no project is in File Explorer. When the person turned on Open at login in the app (off by default), it also opens the app hidden in the tray: a packaged app cannot use the Run key. People can turn it off in Settings → Apps → Startup. | Low: listed in Settings → Apps → Startup and Task Manager, where people turn it off. |
| `windows.protocol` `io.tavya.app` | Links into the app (`io.tavya.app://open?path=…`, `io.tavya.app://ask`) and the sign-in hand-back. | None. |

Not declared, and not needed: `windows.cloudFiles` (sync roots are registered at run time with `StorageProviderSyncRootManager`, which a full-trust app may call; the CI self-test runs inside the installed MSIX), `internetClient` (full trust has it), any other restricted capability. No COM servers, services or drivers.

### Why the app needs runFullTrust (restricted capability justification)

```
tavya is a desktop (Win32/Electron) app packaged with MSIX. It needs runFullTrust to run as a full-trust desktop process: its helper tavya-files.exe registers a Cloud Files sync root (StorageProviderSyncRootManager, CfConnectSyncRoot) so a project's files appear in File Explorer as placeholders and download when opened; the app listens on a one-time 127.0.0.1 port to receive the browser sign-in (RFC 8252); it shows a tray icon and registers a global shortcut. No drivers or services are installed.
```

## Notes for certification (2000)

Partner Center keeps these under **Additional Testing Information** (product menu → Supplemental info), not in the submission: the block goes in Description, and the App Review demo account's email and password (vault item `vi_mx0tt0gkc3d08d90ad`, `mobile/store/review-notes.md` § Demo account) as two entries under **Credentials**, since the description must not hold credentials. Never paste them into this file.

```
tavya is a to-do list where AI agents do the tasks; the app shows the tavya console (https://tavya.io) and adds File Explorer sync, a tray icon, a global Ask shortcut and notifications.

SIGN IN
Click "Sign in": the default browser opens tavya.io. Sign in with the demo account under Credentials, then click "Allow"; the browser hands back to the app. The account has a demo organization (Harbor Studio) with sample projects and tasks; nothing needs buying.

WHERE EACH FEATURE IS
- File Explorer: Files (menu) → project "Research" → the view menu at the top → "Add to File Explorer". Research appears in File Explorer's navigation pane; files download when opened. "Remove from File Explorer" in the same menu takes it out.
- Ask: press Ctrl+Alt+Space anywhere.
- Notifications: Profile → Notifications → "Push to this device".
- Open at login: tray icon menu → "Launch at login".

PURCHASES
Plan & billing uses tavya's own checkout (not the Microsoft Store's), as declared. The demo account is on the free plan and needs nothing.

runFullTrust: see the justification. The startup task ("tavya") starts the File Explorer helper at sign-in; it exits at once when no project is in File Explorer, and opens the app only if "Launch at login" is ticked.
```

## Before submitting (checklist)

1. The CEO's yes for this submission.
2. The Privacy Policy `2026-12-18.2` is live at https://tavya.io/legal/privacy (it mentions File Explorer).
3. Bump `version` in `desktop/package.json`, merge, run Desktop with **release** — the release carries the package, `tavya-<version>-x64.appx`. Its Windows job must be green (MSIX installed, self-test inside it, Open at login on and off, the manifest check).
4. Sign in to the demo account once: answer or archive what the last reviewer left; check project Research has files.
5. Partner Center → tavya → Start submission: Pricing and availability (price: type 0 in the base price, there is no "Free" entry), Properties, Age ratings (IARC; agree to IARC's terms and Save), Packages (upload the .appx: **Store listings unlock only after a package**, which gives them their languages), Store listings (English), Submission options (runFullTrust text). Notes for certification and the demo credentials are on Additional Testing Information. Submit.
6. Identity: the publisher account's verification (ID and selfie) is done (2026-12-18); Partner Center may still ask the account holder to confirm something by email or phone during the first certification.
7. After certification: check the listing at https://apps.microsoft.com/detail/9N2M2T8X46HM, install from the Store on a clean Windows, sign in, add a project to File Explorer. Then a follow-up change can point tavya.io/download's Windows button at the Store listing.

## Risks we know of

- **Web wrapper (Policy 10.1, distinct value)**: the window shows the hosted console. The listing leads with what a tab can't do (File Explorer, Ask shortcut, notifications, tray, Open at login).
- **Policy 10.8 (purchases outside the Store)**: allowed for non-game apps, but the declaration above must be ticked; otherwise a rejection.
- **Reviewers' sign-in**: through the system browser and a loopback port; a locked-down review machine whose browser can't reach 127.0.0.1 would fail sign-in. The notes say what to expect; if it happens, answer through Partner Center.
- **Only scale-100 tiles** in the MSIX: Windows scales them up on high-DPI screens (slightly soft, not a certification failure).
